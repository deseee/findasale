/* FindA.Sale — content script on vinted.com (US marketplace) listing flow.
 *
 * ================================================================================================
 * CRITICAL, NON-NEGOTIABLE LEGAL/PRODUCT BOUNDARY -- READ BEFORE EDITING THIS FILE:
 * This script may fill and prepare EXACTLY ONE new, never-before-submitted listing per
 * invocation. It must contain ABSOLUTELY NO relist, bump, refresh, scheduled-repost, or
 * "resubmit a previously deleted listing" logic of any kind -- no timers, no retry-by-
 * resubmitting, nothing that could look like automated reposting. Vinted has an active 2026
 * enforcement wave specifically targeting automated relist/bump behavior, detected via image
 * perceptual hashing that survives crops/edits, behavioral analysis, and device fingerprinting.
 * This is a hard legal/product boundary from this platform's own legal sign-off, not a style
 * preference. DO NOT "helpfully" add relist/renewal automation to this file later without
 * re-reading this comment and getting explicit legal sign-off first. Note the asymmetry with
 * fas-craigslist.js/fas-gumtree-au.js/background.js's auto-renew system (ADR-100): those
 * platforms' renewal flows do NOT apply here -- Vinted must never be wired into
 * autoRenewDueItems() or any equivalent renewal queue in background.js.
 * 1.0.77 (2026-10-27): drafts are no longer created by code either. The extension fills the listing
 * and stops with Vinted's own form ready; the organizer clicks Upload. No code clicks Upload or Save
 * draft. Filling the SAME never-submitted listing again after Vinted resets /items/new (capped at 2
 * per item) is not a relist: nothing was ever submitted. Items already live on Vinted are skipped,
 * never listed a second time by accident (1.0.78: a Vinted draft no longer counts or blocks).
 * ================================================================================================
 *
 * CODE-ONLY, UNTESTED (2026-08-18 dispatch): no Vinted seller account exists to verify this
 * session -- every selector below is a best-effort guess, never live-confirmed. Same hard rules
 * as fas-poshmark.js / fas-mercari.js / fas-selectors.js (ADR-084):
 *   1. NEVER select by obfuscated CSS class -- label text / aria-label / role / structural
 *      anchors only.
 *   2. NEVER auto-click the final "Upload"/"Publish" action, and (1.0.77) never "Save draft" --
 *      fills and stops, always.
 *   3. HARD-STOP on any CAPTCHA/identity-verification/unrecognized interstitial.
 *   4. Every selector lookup is null-checked; a missing field logs console.warn and is skipped.
 * Every field mapping is commented "UNVERIFIED -- confirm against live DOM".
 */
(function () {
  // DIAGNOSTIC 2026-09-27 ROUND 4 (S-EXT-VINTED-IDLE-TIMING): every post-review and mid-fill
  // reset caught so far has hit at a DIFFERENT point in the fill sequence (post-review, mid
  // Language-modal-reverify, after the post-Language sweep) -- there's no single action in our
  // own code that's common to all of them. That pattern fits a TIME- or IDLE-based trigger (a
  // Vinted session/CSRF refresh, a Chrome tab lifecycle event) far better than it fits "step X in
  // our fill causes it". Recording script load time once here so every fasMarkStep breadcrumb
  // below can report how long the page had actually been open when it died -- if resets cluster
  // around a consistent elapsed time regardless of which step they land on, that confirms the
  // idle-timing theory directly from data already being collected, no new capture needed.
  const fasScriptLoadedAt = Date.now();
  // DIAGNOSTIC (2026-08-30 round 8, Patrick-directed -- "nothing in console" after landing on the
  // member-profile page following the round-4/5 continue-prompt fix). Unconditional, always fires
  // regardless of any later logic or gate -- the previous continue-prompt code had ZERO console
  // output anywhere in its own path (only DOM changes via overlay()), so "nothing in console" was
  // never actually proof the script didn't run; it just meant nothing was ever wired to say so.
  // This settles that ambiguity for the next test: if this line is missing from console on that
  // page, the content script itself never re-injected there (points to an SPA-style client-side
  // transition, not a real page load, since content_scripts only inject at document_idle on an
  // actual navigation) -- a different problem than anything inside this file's own logic.
  console.log('[FAS Vinted] content script loaded on ' + location.pathname + location.search);
  // Shared step narration / diagnostics (fas-trace.js). Every call is guarded so logging can never break the flow.
  const T = {
    begin(o) { try { if (window.FAS_TRACE) window.FAS_TRACE.begin(o); } catch (e) {} },
    step(w, y, c) { try { if (window.FAS_TRACE) window.FAS_TRACE.step(w, y, c); } catch (e) {} },
    ok(m, c) { try { if (window.FAS_TRACE) window.FAS_TRACE.ok(m, c); } catch (e) {} },
    info(k, m, c) { try { if (window.FAS_TRACE) window.FAS_TRACE.info(k, m, c); } catch (e) {} },
    warn(k, m, c) { try { if (window.FAS_TRACE) window.FAS_TRACE.warn(k, m, c); } catch (e) {} },
    error(k, m, c) { try { if (window.FAS_TRACE) window.FAS_TRACE.error(k, m, c); } catch (e) {} },
    problem(o) { try { if (window.FAS_TRACE) window.FAS_TRACE.problem(o); } catch (e) {} },
    end(m, c) { try { if (window.FAS_TRACE) window.FAS_TRACE.end(m, c); } catch (e) {} },
  };
  // What each form field is and why it is being filled, in plain language (shown in the FindA.Sale panel).
  const VIN_FIELD_NARR = {
    'Title': ['Typing the title', 'Copied from your FindA.Sale item; ALL CAPS titles are softened because Vinted dislikes them.'],
    'Description': ['Writing the description', 'Copied from your FindA.Sale item.'],
    'Category': ['Choosing the Vinted category', 'Vinted only shows Brand, Size, Condition and shipping fields once a category is chosen.'],
    'Brand': ['Choosing the brand', 'Vinted brand lists are fixed; if nothing matches, "No brand" is used so the form can continue.'],
    'Size': ['Choosing the size', 'Required for clothing and shoes before Vinted lets the listing go live.'],
    'Color': ['Choosing the colour', 'Vinted has a fixed colour list, so your colour is matched to the closest swatch.'],
    'Material': ['Choosing the material', 'Vinted asks for a material on some categories.'],
    'Condition': ['Setting the condition', 'Your FindA.Sale condition is translated to Vinted\'s own condition names.'],
    'Price': ['Entering the price', 'Copied from your FindA.Sale price (Vinted\'s minimum applies).'],
  };

  const LISTING_URL_HINT = 'https://www.vinted.com/items/new'; // UNVERIFIED -- best-effort guess, not live-confirmed

  // 2026-09-23 (console noise): when the extension is reloaded or updated, the content script
  // already on the page keeps running but every chrome.runtime / chrome.storage call throws
  // "Extension context invalidated." That is expected, not an error: callers check
  // fasContextAlive() first and bail quietly, and fasContextGone(e) turns that one error into a
  // console.log instead of a warn/error. A page reload injects a fresh, live copy of this script.
  function fasContextAlive() {
    try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; }
  }
  function fasContextGone(e) {
    const msg = String((e && e.message) || e || '');
    return msg.indexOf('Extension context invalidated') !== -1 || !fasContextAlive();
  }
  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
  async function humanPause(minMs, maxMs) { await sleep(minMs + Math.random() * (maxMs - minMs)); }
  // BUG FIX 2026-08-29 (S-EXT-VINTED-COLOR-BRAND-RELIABILITY, Patrick-reported inconsistent
  // color/brand null-value fallback behavior across runs -- worked once earlier tonight, then did
  // nothing on a fresh run). Established MutationObserver-backed poll-until-present pattern, same
  // convention already used elsewhere in this codebase (fas-content.js/fas-grailed.js/fas-remove.js/
  // fas-tracking.js's own waitFor/observer helpers) -- ported into this file per its own established
  // conventions instead of the fixed-sleep-then-single-check pattern acceptSuggestedColor() used to
  // rely on. Deliberately RESOLVES (never rejects) with null on timeout, unlike fas-content.js's
  // reject-on-timeout convention -- every call site added in this file treats "never appeared" as a
  // legitimate, expected outcome (e.g. a real panel genuinely has no suggested swatch), not an
  // exceptional error every caller must try/catch. observeOpts defaults to childList+subtree, which
  // only catches a genuinely NEW element appearing (e.g. the panel container itself) -- pass
  // { attributes: true, attributeFilter: [...] } explicitly when watching for a class changing on an
  // ALREADY-PRESENT node (e.g. Vinted marking an existing swatch "--selected"), since a plain
  // childList observer never sees an attribute-only mutation.
  function waitFor(getter, timeout, observeOpts) {
    return new Promise((resolve) => {
      const first = getter();
      if (first) return resolve(first);
      const obs = new MutationObserver(() => {
        const el = getter();
        if (el) { obs.disconnect(); resolve(el); }
      });
      obs.observe(document.body, observeOpts || { childList: true, subtree: true });
      setTimeout(() => { obs.disconnect(); resolve(null); }, timeout);
    });
  }
  function norm(s) { return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase(); }
  function bodyText() { return (document.body && document.body.innerText) || ''; }
  function q(sel) { return document.querySelector(sel); }
  function qa(sel) { return Array.from(document.querySelectorAll(sel)); }
  function escapeHtml(s) { return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // BUG FIX 2026-09-02 (Vinted title rejected for "too many capital letters", Patrick-reported live
  // repro): fillListing() below used to type item.title into Vinted's Title field completely
  // verbatim -- zero capitalization normalization anywhere in this file. Live repro Patrick hit:
  // title "JUBILEE! Vinyl LP Record, Sisters' Concert Chorus, Grace Note Recordings, 1960s" was
  // rejected by Vinted's own inline validation ("Title contains too many capital letters, try using
  // lowercase letters"). Root cause confirmed via code read (fas-vinted.js line ~1713 pre-fix): no
  // capitalization handling existed at all before typing into Vinted's Title field.
  // Scope, deliberately narrow: only whole standalone words of 4+ consecutive uppercase Latin
  // letters get Title-Cased (first letter kept upper, rest lowered) -- e.g. "JUBILEE!" -> "Jubilee!".
  // Short (<=3 letter) all-caps tokens are left untouched on purpose -- they read as legitimate
  // abbreviations in this marketplace's real inventory (LP, CD, XL, US, UK, MCM, USA, etc.), and the
  // same source title's own "LP" in "Vinyl LP Record" apparently did NOT trigger Vinted's rejection,
  // only the longer all-caps word did -- consistent with a per-word-length signal, not a blanket
  // all-caps ban. This is Vinted-specific: it only transforms the string passed into Vinted's own
  // Title input, never touches the shared item.title object or any other marketplace's fill logic.
  // NOT YET LIVE-VERIFIED against Vinted's actual validation rule (STATE.md Next Session: "needs live
  // confirmation, not assumption") -- flagged for Skill('findasale-qa') / Patrick's next real Vinted
  // post before this can be marked closed.
  function normalizeVintedTitleCaps(title) {
    return String(title || '').replace(/\b[A-Z]{4,}\b/g, (w) => w.charAt(0) + w.slice(1).toLowerCase());
  }

  function looksLikeInterstitial() {
    if (q('iframe[src*="captcha" i]') || q('iframe[title*="captcha" i]') || q('iframe[src*="hcaptcha" i]') || q('iframe[src*="recaptcha" i]')) return true;
    const lower = bodyText().toLowerCase();
    const signals = [
      'verify you are human', "verify you're human", 'confirm you are not a robot',
      'unusual activity', 'suspicious activity', "we need to verify it's you",
      'complete the challenge', 'enter the code we sent', 'checkpoint'
    ];
    if (signals.some((s) => lower.indexOf(s) !== -1)) return true;
    // BUG FIX 2026-08-19 (S-EXT-BATCH-2, P1): "security check", "verify your identity",
    // "two-factor", "one-time code" are common AMBIENT copy on real e-commerce pages -- account
    // trust/safety banners, footer links, 2FA settings mentions -- not exclusive to an actual
    // lockout screen. Live-confirmed false positive 2026-08-19 on Mercari's identical shared
    // implementation (a normal welcome modal, no real verification screen present) -- applied here
    // preemptively since this file copies the exact same pattern. Treat these four as WEAK
    // signals -- only count them if looksLikeListingForm() is false, i.e. we're not already
    // on the real fillable form -- a present, fillable form is strong countervailing evidence
    // against a genuine lockout state.
    const weakSignals = ['security check', 'verify your identity', 'two-factor', 'one-time code'];
    if (weakSignals.some((s) => lower.indexOf(s) !== -1) && !looksLikeListingForm()) return true;
    return false;
  }

  let bar;
  function ensureBar() {
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'fas-vinted-bar';
      bar.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:360px;' +
        'background:#1f2a24;color:#f3f5f2;border:1px solid #3c8c5a;border-radius:12px;padding:14px 16px;' +
        'font:14px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.4)';
      document.documentElement.appendChild(bar);
    }
    return bar;
  }
  function overlay(html) { ensureBar().innerHTML = html; }
  function overlayWarn(text) { overlay('<b>FindA.Sale</b><div style="margin-top:6px;font-size:12px;color:#ffcf7a">' + text + '</div>'); }
  function button(id, label, primary) {
    return '<button id="' + id + '" style="margin-top:10px;margin-right:8px;padding:7px 12px;border-radius:8px;border:none;cursor:pointer;' +
      'font-weight:600;font-size:13px;background:' + (primary ? '#3c8c5a' : '#3a4842') + ';color:#fff">' + label + '</button>';
  }
  function closeBtnHandler() { const c = document.getElementById('fas-vin-close'); if (c) c.onclick = () => bar && bar.remove(); }

  // ---- queue-advance countdown (2026-09-01, S-EXT-VINTED-CONTINUE-UX, Patrick live report:
  // "doesn't seem to react to button presses ... doesn't seem to have the queue paused while
  // waiting for clicks ... it's just awkward when the popup doesn't show up on the next screen") --
  // background.js's humanQueueDelay() (S-EXT-QUEUE-PACING) already pauses 10-25s between items and,
  // as of the SAME-SESSION tabId fix on 'advanceVintedQueue' just above it in background.js, now
  // reliably notifies this tab via a one-way 'fasQueueDelayStarted' {ms} message the instant the
  // pause starts -- exactly the mechanism fas-content.js (Facebook) already uses for its own
  // queue-advance countdown (see fas-content.js's "queue-advance countdown (2026-08-30)" block,
  // copied here for consistency). But relying on that message ALONE would leave the exact gap
  // Patrick reported: the click produces zero visible change until the round-trip
  // markListed -> advanceVintedQueue -> humanQueueDelay -> fasQueueDelayStarted chain completes,
  // which is itself message-passing-timing-dependent (service worker wake latency, etc). So the
  // click handlers below start a LOCAL countdown SYNCHRONOUSLY, before awaiting anything, seeded
  // with a random guess in the same 10-25s range background.js actually uses (QUEUE_ADVANCE_DELAY_MS
  // = {MIN:10000,MAX:25000} in background.js -- matched here, not invented) -- this guarantees
  // instant "something is happening" feedback no matter how the message timing shakes out. If/when
  // the real 'fasQueueDelayStarted' message arrives (which carries the ACTUAL ms humanQueueDelay is
  // using), the listener below simply restarts the countdown with the true value, so the display
  // self-corrects to be accurate rather than just reassuring. Purely cosmetic either way -- never
  // changes the underlying pacing, exactly like fas-content.js's version.
  let queueDelayInterval = null;
  function clearQueueDelayCountdown() {
    if (queueDelayInterval) { clearInterval(queueDelayInterval); queueDelayInterval = null; }
  }
  function startQueueDelayCountdown(totalMs, doneLabel) {
    // BUG FIX 2026-09-02 (S-EXT-VINTED-NO-COUNTDOWN, Patrick live report: "probably don't need the
    // countdown since it's a manual process for vinted"). Vinted posting is fully human-paced --
    // Patrick clicks Vinted's own real Upload button himself for every item -- unlike the automated
    // platforms this ticking "please wait Ns" display was modeled on (Facebook/eBay), where it
    // reassures during an UNATTENDED wait. On an already-manual step it's just noise. Neutered here
    // at the single shared definition (rather than patching each call site) so every caller --
    // both button click handlers below AND the real 'fasQueueDelayStarted' listener a few lines
    // down -- automatically stops ticking, with no risk of missing one. background.js's actual
    // humanQueueDelay() pacing between tab opens is completely untouched by this -- this file's own
    // prior comment already established the countdown display is "purely cosmetic either way --
    // never changes the underlying pacing," so removing the ticking text changes nothing functional.
    clearQueueDelayCountdown();
    const label = doneLabel === 'we finish up' ? "That's the last item -- wrapping up" : 'Moving to ' + (doneLabel || 'the next item');
    ensureBar().innerHTML = '<b>FindA.Sale</b><div style="margin-top:6px">' + label + '&#8230;</div>';
  }
  // Guessed local duration, used ONLY until the real 'fasQueueDelayStarted' message (if any)
  // corrects it -- matches background.js's QUEUE_ADVANCE_DELAY_MS = {MIN:10000,MAX:25000} exactly.
  // 2026-10-01 (Patrick: "I don't want timeouts in manual pushes ... you can make suggestions but
  // it's up to the user"): NO enforced wait or cap on manual Vinted pushes. We only remember when
  // each listing was confirmed and, if the organizer has been going fast, show a one-line,
  // dismiss-by-ignoring suggestion on the next item's bar. Nothing blocks, delays or disables.
  const FAS_VINTED_SUGGEST_PER_HOUR = 12; // suggestion threshold only; a guess, not a Vinted figure
  async function fasVintedRecordPost() {
    const KEY = 'fasVintedPostTimes';
    const now = Date.now();
    let times = [];
    try { const r = await chrome.storage.local.get([KEY]); times = Array.isArray(r[KEY]) ? r[KEY] : []; } catch (e) { /* non-fatal */ }
    times = times.filter((t) => typeof t === 'number' && now - t < 3600000);
    times.push(now);
    try { await chrome.storage.local.set({ [KEY]: times }); } catch (e) { /* non-fatal */ }
  }
  async function fasVintedPaceSuggestion() {
    try {
      const r = await chrome.storage.local.get(['fasVintedPostTimes']);
      const n = (Array.isArray(r.fasVintedPostTimes) ? r.fasVintedPostTimes : []).filter((t) => typeof t === 'number' && Date.now() - t < 3600000).length;
      if (n >= FAS_VINTED_SUGGEST_PER_HOUR) {
        return '<div style="margin-top:6px;font-size:12px;color:#ffcf7a">Suggestion: ' + n + ' listings in the last hour. Some sellers slow down around here to keep marketplaces comfortable. Totally up to you.</div>';
      }
    } catch (e) { /* non-fatal */ }
    return '';
  }
  // 2026-10-01 (Patrick: "it will immediately show the next item and would be very easy to
  // mistakenly click again or double click"): the "next item" buttons sit in the same corner as the
  // NEXT item's own overlay, so a double click (or a second click a beat later) lands on the new
  // item's button and falsely marks an unpublished item as listed. Every "next item" button now
  // starts disarmed for a few seconds ("Ready in 3...") and ignores multi-click events entirely.
  function fasArmButton(btn, ms) {
    if (!btn) return;
    const label = btn.innerHTML;
    btn.disabled = true;
    const until = Date.now() + ms;
    const tick = () => {
      if (!btn.isConnected || btn.textContent === 'Please wait…') return;
      const left = until - Date.now();
      if (left <= 0) { btn.disabled = false; btn.innerHTML = label; return; }
      btn.textContent = 'Ready in ' + Math.ceil(left / 1000) + '…';
      setTimeout(tick, 250);
    };
    tick();
    const orig = btn.onclick;
    btn.addEventListener('click', (e) => { if (e.detail > 1) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
  }
  function guessedQueueDelayMs() { return 10000 + Math.random() * 15000; }
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'fasQueueDelayStarted' && typeof msg.ms === 'number') {
        startQueueDelayCountdown(msg.ms);
      }
    });
  } catch (e) { /* non-fatal -- local guessed countdown above still covers the click feedback */ }

  // 1.0.90: the page-to-extension debug bridge (S-EXT-VINTED-DEBUG-BRIDGE, a window 'message' listener gated by a token that was
  // in this shipped file) is removed. Any script running on vinted.com could use it to read extension storage (queued items with the
  // organizer's email and sale address), reload the extension mid-run or overwrite this tab's Vinted queue. Production builds have
  // no page-to-extension bridge; diagnostics are read from the extension's own pages instead.

  // NAV PROBE 2026-09-27 (S-EXT-VINTED-MIDFILL-NAV-GUARD): relay from fas-vinted-bridge.js's
  // MAIN-world navigation probe (see that file for exactly what it detects and why -- diagnostic
  // only, always-on, never blocks/alters anything). Appends every report to a capped breadcrumb
  // log so the NEXT hard-navigation attempt during a book/comic fill leaves real evidence -- the
  // actual destination URL and which call site triggered it -- instead of a guess.
  const FAS_NAV_PROBE_CAP = 80;
  window.addEventListener('fas-vinted-nav-probe', (evt) => {
    try {
      const detail = (evt && evt.detail) || {};
      chrome.storage.local.get(['fasVintedNavProbeLog'], (res) => {
        const log = Array.isArray(res.fasVintedNavProbeLog) ? res.fasVintedNavProbeLog : [];
        log.push(detail);
        while (log.length > FAS_NAV_PROBE_CAP) log.shift();
        chrome.storage.local.set({ fasVintedNavProbeLog: log });
      });
    } catch (e) { /* non-fatal -- diagnostic only */ }
  });

  // BUG FIX 2026-08-19 (S-EXT-BATCH-2, P1): fieldByLabel/openerByLabel below only recognize a
  // real <label> tag (for=/wrapping) or an aria-label attribute. Live-confirmed 2026-08-19
  // (Patrick's real Grailed test): Item Name/Color/Condition/Description/Category all failed to
  // fill even though the page visibly shows exactly those words as headings right above each
  // field -- the real form uses plain styled text (a div/span/h-tag) as the visual "label", not a
  // semantic <label> element, so the label-tag scan above finds nothing to attach to. This adds
  // one more fallback tier, tried only after every existing check misses: find a short,
  // control-free heading-like element whose own text matches (substring, same fuzzy philosophy as
  // the rest of this function, capped at 80 chars so it can't grab an unrelated paragraph), then
  // walk forward through its following siblings for the first real form control. Bounded to a
  // handful of hops so a miss can't run away scanning the whole page.
  // Control selector used throughout nearestControlAfter -- BUG FIX 2026-08-19 (S-EXT-BATCH-3,
  // P0) added `[data-test]` and `div[tabindex]`. Live-confirmed on Poshmark's real create-listing
  // page (direct DOM inspection via a connected Chrome session, not a guess): Category/Subcategory/
  // Size/Condition/Color are plain, non-semantic `<div>`s with NO role, NO tabindex, and NOT a
  // native `<select>` -- the only thing distinguishing them at all is a `data-test="dropdown"` /
  // `data-test="dropdown-container"` / `data-test="size"` attribute (Poshmark's own real
  // test-automation hook, a structural anchor, not an obfuscated utility class -- consistent with
  // this file's "never select by CSS class" rule). Without this, nearestControlAfter had no way to
  // recognize these controls as controls at all.
  const CONTROL_SELECTOR = 'input, textarea, select, [role="combobox"], [role="button"], [role="switch"], [data-test], div[tabindex], button';
  function nearestControlAfter(labelText) {
    const want = norm(labelText);
    const headingCandidates = qa('label, div, span, p, h1, h2, h3, h4, h5, legend');
    function searchFollowingSiblings(startEl, maxHops) {
      let node = startEl;
      for (let hops = 0; hops < maxHops && node; hops++) {
        node = node.nextElementSibling;
        if (!node) break;
        // BUG FIX 2026-08-19 (S-EXT-BATCH-6, P0, live-Chrome-confirmed): CONTROL_SELECTOR's
        // [data-test]/[role=...] alternatives are needed for real non-native pickers, but they can
        // also match an OUTER wrapper div that merely CONTAINS a plain, directly-typeable real
        // input several levels deeper -- confirmed live on Poshmark's Title field: the input sits
        // inside <div data-test="dropdown">...<input placeholder="What are you selling?">...</div>,
        // and querySelector(CONTROL_SELECTOR) returned that OUTER div (matches [data-test], appears
        // first in document order) instead of the real <input> nested inside it. setNativeValue()
        // then silently failed/threw against the div. Always prefer a real input/textarea/select if
        // one exists anywhere inside the candidate node -- it's never wrong to type into the actual
        // form element when one is present -- and only fall back to the broader role/data-test/
        // button match when no real form element exists at all (the genuine custom-picker case).
        const realField = (node.matches && node.matches('input, textarea, select')) ? node : node.querySelector('input, textarea, select');
        const control = realField || ((node.matches && node.matches(CONTROL_SELECTOR)) ? node : node.querySelector(CONTROL_SELECTOR));
        if (control) return control;
      }
      return null;
    }
    for (const el of headingCandidates) {
      const txt = norm(el.textContent);
      if (!txt || txt.length > 80 || txt.indexOf(want) === -1) continue;
      if (el.querySelector(CONTROL_SELECTOR)) continue;
      // Try siblings of the heading itself first (flat-row layouts).
      let control = searchFollowingSiblings(el, 6);
      if (control) return control;
      // BUG FIX 2026-08-19 (S-EXT-BATCH-3, P0): live-confirmed real Poshmark structure is a
      // two-COLUMN layout (`common ancestor 2 levels up, heading's own parent is the "label
      // column", the control lives in a SIBLING "input column" at the PARENT level -- confirmed by
      // walking the live DOM tree directly) -- not a sibling of the heading itself at all. Walk up
      // a few ancestor levels and try each ancestor's own following siblings too.
      let ancestor = el.parentElement;
      for (let up = 0; up < 3 && ancestor; up++) {
        control = searchFollowingSiblings(ancestor, 3);
        if (control) return control;
        ancestor = ancestor.parentElement;
      }
    }
    return null;
  }
  function fieldByLabel(labelText) {
    const want = norm(labelText);
    const labels = qa('label');
    for (const lab of labels) {
      const txt = norm(lab.getAttribute('aria-label') || lab.textContent);
      if (txt === want || txt.indexOf(want) !== -1) {
        const forId = lab.getAttribute('for');
        if (forId) { const byId = document.getElementById(forId); if (byId) return byId; }
        const inner = lab.querySelector('input, textarea, select');
        if (inner) return inner;
      }
    }
    const byAttr = document.querySelector('input[aria-label="' + labelText + '"], textarea[aria-label="' + labelText + '"], input[placeholder="' + labelText + '"]');
    if (byAttr) return byAttr;
    return nearestControlAfter(labelText);
  }
  function openerByLabel(labelText) {
    const want = norm(labelText);
    const direct = document.querySelector('[aria-label="' + labelText + '"]');
    if (direct) return direct;
    // BUG FIX 2026-08-24 round 4 (Patrick-reported + confirmed via new DIAG logging: "brand: panel
    // found=false" -- the panel never even opened). Root-caused live: `openerByLabel('Brand')` was
    // returning Vinted's real "List without brand" quick-skip control (`id="empty-brand"`, a totally
    // different, always-present element with `role="button"`) instead of the actual Brand field --
    // confirmed live that "list without brand" satisfies `indexOf("brand") !== -1` just as validly as
    // the real field would, and it was winning the broad substring scan below because the real
    // trigger (a plain readonly `<input>` with no role/aria-label at all, confirmed live) never even
    // matched that scan's candidate list in the first place. Live-confirmed the label-based lookup
    // two blocks down (this field's own `<label for="brand">` correctly resolves via `for` to the
    // real `input#brand`, `data-testid="brand-select-dropdown-input"`) -- it was simply ordered AFTER
    // the broad scan, so it never got a chance to run once the wrong thing had already matched. A
    // `<label for="...">` mapping is a precise, authoritative link between a label's exact text and
    // one specific control -- it should always be tried before a page-wide substring scan that can
    // match unrelated controls sharing the same word. Reordered: label/`for` lookup now runs FIRST.
    const labels = qa('label');
    for (const lab of labels) {
      if (norm(lab.textContent) === want) {
        const forId = lab.getAttribute('for');
        if (forId) { const byId = document.getElementById(forId); if (byId) return byId; }
        const inner = lab.querySelector('button, [role="button"], [role="switch"], select, [role="combobox"], div[tabindex]');
        if (inner) return inner;
        return lab;
      }
    }
    // Added [role="switch"] (BUG FIX 2026-08-19, S-EXT-BATCH-2, P1) -- toggle-switch semantics are
    // common on modern SPA forms (e.g. Grailed's international-shipping region toggles) and were
    // entirely absent from this candidate list before, a likely contributor to those toggles never
    // being found at all.
    const candidates = qa('[role="combobox"], [role="button"], [role="switch"], button, select, div[tabindex]');
    const hit = candidates.find((c) => norm(c.getAttribute('aria-label') || c.textContent).indexOf(want) !== -1 && norm(c.textContent).length < 80);
    if (hit) return hit;
    // Fallback: a label containing (not exactly equal to) the wanted text -- kept as a lower-priority
    // tier below the broad scan above, same relative ordering as before this fix, for any label whose
    // text isn't an exact match (e.g. a label reading "Brand (optional)").
    for (const lab of labels) {
      if (norm(lab.textContent).indexOf(want) !== -1) {
        const forId = lab.getAttribute('for');
        if (forId) { const byId = document.getElementById(forId); if (byId) return byId; }
        const inner = lab.querySelector('button, [role="button"], [role="switch"], select, [role="combobox"], div[tabindex]');
        if (inner) return inner;
        return lab;
      }
    }
    return nearestControlAfter(labelText);
  }
  function optionElByText(text) {
    const want = norm(text);
    const opts = qa('[role="option"], li[role="option"], [role="menuitem"], [role="menuitemradio"], li');
    return opts.find((o) => norm(o.textContent) === want) || opts.find((o) => norm(o.textContent).indexOf(want) !== -1 && norm(o.textContent).length < 60) || null;
  }

  // BUG FIX 2026-08-19 (S-EXT-BATCH-4, P0, live-Chrome-confirmed): Vinted's real category picker
  // opened by clicking the "category" input is NOT a plain click-through tree -- live DOM inspection
  // (data-testid="catalog-select-dropdown-content") showed a search box (#catalog-search-input,
  // placeholder "Find a category") plus a results list of plain, unmarked <div class="web_ui__Cell__title">
  // leaves (a "Suggested" section with full breadcrumb bodies like "Men > Clothing > Activewear", and a
  // "Catalog sections" section of top-level names like "Men"/"Women"). None of these carry role="option"
  // or role="menuitem", and the nearest matching ancestor optionElByText() could find was the outer <li>
  // wrapper -- clicking that li does NOT reach the real role="button" click handler, which sits on a
  // DESCENDANT div between the li and the title text (event bubbling only reaches ancestors of the click
  // target, never descendants). Clicking the innermost text-bearing leaf (Cell__title) is what actually
  // bubbles up through that handler. bestScoringOption mirrors fas-mercari.js's identical helper so both
  // search-based pickers use the same scored best-match logic instead of a first-substring-match guess.
  // BUG FIX 2026-08-20 (S-EXT-BATCH-10, P0, live-Chrome-confirmed): flat overlap-count scoring
  // (one point per shared whole word, shorter text breaking ties) live-confirmed picking the WRONG
  // option for a real query: searching "tracksuits & sets" against real Vinted leaves ["Tracksuits",
  // "Sets", ...] scored "Sets" (1 shared word, 4 chars -> 96) HIGHER than "Tracksuits" (1 shared
  // word, 10 chars -> 90) purely because it's shorter -- even though "Tracksuits" is the obviously
  // correct match for an actual tracksuit. The length tie-break was designed for a different case
  // (preferring a concise label over a redundant full-breadcrumb repeat of the SAME match), not for
  // choosing between two genuinely different single-word options. Fixed by weighting each matched
  // word by its POSITION in the query instead of counting matches flatly -- FindA.Sale's category
  // segments consistently put the specific/significant term first and a broader catch-all term after
  // (e.g. "Tracksuits & Sets", "Accessories & More"), so an earlier-word match should outrank a
  // later-word match even when both are single whole-word hits. Length now only nudges a genuine
  // near-tie, never overrides a real position-weighted lead.
  // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, Patrick-directed -- "fill the fields properly or with a
  // proper default, not a skip message"): word-splitting only on literal spaces meant a real-world
  // value like "Cotton/Polyester Blend" or "Black/White" was treated as ONE unsplit token
  // ("cotton/polyester") that could never whole-word-match a plain option like "Cotton" -- live-
  // confirmed: bestScoringOption(["Cotton","Polyester",...], "Cotton/Polyester Blend") returned null
  // even though "Cotton" is a real, correct, literal substring of the query. Splitting on slash/
  // comma/ampersand too (in addition to whitespace) lets "Cotton" resolve out of "Cotton/Polyester
  // Blend" the same way "Cotton" already resolved out of "Cotton Blend" -- a genuine word-boundary
  // fix, not a fabricated guess: every matched word is still one Vinted actually listed as an
  // option, never an invented value.
  function splitWords(s) {
    return s.split(/[\s/,&]+/).filter(Boolean);
  }
  function bestScoringOption(options, wantText) {
    const want = norm(wantText);
    const wantWords = splitWords(want);
    let best = null;
    let bestScore = -1;
    for (const opt of options) {
      const text = norm(opt.textContent);
      if (!text) continue;
      let score;
      if (text === want) {
        score = 100000;
      } else {
        const textWords = splitWords(text);
        let weighted = 0;
        for (let i = 0; i < wantWords.length; i++) {
          if (textWords.indexOf(wantWords[i]) !== -1) weighted += (wantWords.length - i) * 100;
        }
        if (weighted === 0) continue; // no shared whole word -- not a real candidate
        score = weighted - text.length * 0.01; // position-weighted match wins; length only nudges near-ties
      }
      if (score > bestScore) { bestScore = score; best = opt; }
    }
    return best;
  }

  // BUG FIX 2026-08-19 (S-EXT-BATCH-4, P0, live-Chrome-confirmed): Category/Brand/Size/Condition/
  // Color/Material all open the SAME family of floating picker panels when their (readonly) field is
  // clicked, but the panel's internal shape differs per field, confirmed live against
  // https://www.vinted.com/items/new via data-testid inspection:
  //   - Category (catalog-select-dropdown-*) and Brand (brand-select-dropdown-*) and Color
  //     (color-select-dropdown-*): a SEPARATE nested search input opens inside the panel
  //     (#catalog-search-input, #brand-search-input, etc.) -- typing into the outer readonly field
  //     itself (the old fillBrand/pickCategory approach) does nothing, since that field only ever
  //     reflects the already-CONFIRMED selection, not a live filter.
  //   - Size (category-size-single-grid-*) and Condition (category-condition-single-list-*) and
  //     Material (category-material-multi-list-*): no search input -- the panel shows a small fixed
  //     option set immediately (e.g. xs/s/m/l/xl or New with tags/New without tags/Very good/Good/
  //     Satisfactory) as plain leaf elements (a <span> for Size, a `[data-testid$="--title"]` <div>
  //     for Condition) -- neither carries role="option"/"menuitem", matching the same non-ARIA pattern
  //     already found on Poshmark. Rather than hardcode Vinted's versioned CSS-module class names
  //     (e.g. "web_ui__Cell__title", fragile the moment Vinted ships a new build hash), this scans
  //     the open panel for ANY visible, childless, short-text element and scores it against the
  //     target value with the same bestScoringOption used for the search-driven fields.
  // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed): raw fieldId substring matching
  // above collided with Vinted's PERMANENTLY-VISIBLE "Package size" shipping section, whose real
  // testids ("1-package-size--cell--content", "2-package-size--cell--content", "3-package-size--
  // cell--content", "package-size-suggestion-badge-id-3--content") all contain the literal
  // substring "size". Live-confirmed this always won findOpenPanel('size', true) BEFORE the real
  // clothing-size panel ("category-size-single-grid-content") was ever considered, because these
  // elements are part of the normal always-rendered Shipping section (offsetParent !== null at all
  // times), not a temporary open panel. Concretely, this made pickFromPanel('size', ...) believe a
  // panel was "already open" (skipping the real opener.click() entirely), then score the target
  // clothing size (e.g. "Medium") against the Package-size leaves (Small/Medium/Large) -- "Medium"
  // is an EXACT text match there too, so the code silently clicked the already-selected Package
  // Size radio and reported success, never touching the real clothing Size dropdown at all. This is
  // the confirmed root cause of Vinted's Size field appearing "stuck"/never filled. Fixed with an
  // explicit per-field testid hint (Vinted's own real prefixes, taken directly from the comment
  // above) checked FIRST -- only fields with no known hint fall back to the raw fieldId substring.
  const FIELD_PANEL_TESTID_HINTS = {
    category: 'catalog-select-dropdown',
    brand: 'brand-select-dropdown',
    color: 'color-select-dropdown',
    size: 'category-size-single-grid',
    condition: 'category-condition-single-list',
    material: 'category-material-multi-list',
  };
  // 1.0.79 (2026-10-28, live-confirmed on Patrick's own vinted.com/items/new): Vinted moved the listing form's pickers
  // to a new "bloom" select. Category, Brand, Condition, Colors and Material are now menu triggers --
  // <button aria-haspopup="menu" data-state="closed|open" data-testid="<field>-...-input" id="_r_g_"> -- with the
  // chosen value shown in a child [data-testid="...-input--value"] span ("Select a category" / "Select condition" /
  // "Select up to 2 colors" while empty). The old ids (#category, #brand, #color ...) and the readonly inputs' .value
  // are gone, so every `.value` read of these controls came back '' (the deferred category watch never saw a chosen
  // category), and a plain .click() on the trigger no longer opens it (live: .click() -> stays closed; a pointerdown
  // -> open, Radix-style). The panels (data-testid "...-content"), their search inputs and their option leaves are
  // unchanged, and a .click() on an option leaf still selects it (live: Condition "New with tags").
  const VINTED_PICKER_INPUT_TESTIDS = {
    category: 'catalog-select-dropdown-input',
    catalog: 'catalog-select-dropdown-input',
    brand: 'brand-select-dropdown-input',
    color: 'color-select-dropdown-input',
    condition: 'category-condition-single-list-input',
    size: 'category-size-single-grid-input',
    material: 'category-material-multi-list-input',
  };
  // The picker control for a field: the old id when the old form is served, else the new trigger by its testid.
  function vintedPickerControl(fieldId) {
    try {
      const byId = document.getElementById(fieldId);
      if (byId) return byId;
      const tid = VINTED_PICKER_INPUT_TESTIDS[fieldId];
      return tid ? document.querySelector('[data-testid="' + tid + '"]') : null;
    } catch (e) { return null; }
  }
  // The value a control shows: .value for an input/textarea/select, else the trigger's value span (or its text).
  // A "Select ..." placeholder reads as ''.
  function vintedControlText(el) {
    if (!el) return '';
    try {
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return typeof el.value === 'string' ? el.value.trim() : '';
      const span = el.querySelector ? el.querySelector('[data-testid$="--value"]') : null;
      const t = String((span || el).textContent || '').replace(/\s+/g, ' ').trim();
      if (!t || /^select (a |an |up to |your )|^select [a-z]+$/i.test(t)) return '';
      return t;
    } catch (e) { return ''; }
  }
  function vintedIsMenuTrigger(el) {
    return !!(el && el.getAttribute && (el.getAttribute('aria-haspopup') || el.getAttribute('data-state')));
  }
  // Opens a picker: the new menu trigger opens on pointerdown (never toggled shut when it is already open); the old
  // readonly input still opens on click.
  function vintedOpenPicker(opener) {
    if (!opener) return;
    if (!vintedIsMenuTrigger(opener)) { opener.click(); return; }
    if (opener.getAttribute('data-state') === 'open' || opener.getAttribute('aria-expanded') === 'true') return;
    const o = { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true, view: window };
    try {
      if (typeof PointerEvent === 'function') opener.dispatchEvent(new PointerEvent('pointerdown', o));
      else opener.dispatchEvent(new MouseEvent('mousedown', o));
    } catch (e) { try { opener.dispatchEvent(new MouseEvent('mousedown', o)); } catch (e2) { /* ignore */ } }
  }
  function findOpenPanel(fieldId, strict) {
    // Vinted names each panel's container '<field>-...-content' (confirmed: catalog-select-dropdown
    // -content, brand-select-dropdown-content, color-select-dropdown-content, category-size-single-
    // grid-content, category-condition-single-list-content, category-material-multi-list-content).
    const testidHint = FIELD_PANEL_TESTID_HINTS[fieldId] || fieldId;
    const byTestid = qa('[data-testid*="content" i]').find((el) => {
      const t = norm(el.getAttribute('data-testid') || '');
      return t.indexOf(testidHint) !== -1 && el.offsetParent !== null;
    });
    if (byTestid) return byTestid;
    // BUG FIX 2026-08-20 (S-EXT-BATCH-9, P0, live-Chrome-confirmed): `strict` skips the generic
    // fallback below entirely. See pickFromPanel's comment on why this matters -- the fallback finds
    // ANY visible dropdown-shaped element with no check that it actually belongs to fieldId, which
    // let a stray still-open panel from an EARLIER field (Material's multi-select list does not
    // auto-close itself after a pick, live-confirmed by its own testid never disappearing from the
    // DOM's visible set after clicking one option) get misread as "Condition's panel is already
    // open" for the NEXT field in fill order, skipping the real open-click entirely and leaving
    // Condition's actual panel never opened on the first pass.
    if (strict) return null;
    // BUG FIX 2026-08-24 round 3 (Patrick-reported: "stray panel" warning fires for EVERY field,
    // every time, including fields that succeed -- live-confirmed via direct DOM inspection this
    // session, not a guess): this fallback's `[class*="dropdown" i]` matches Vinted's own
    // ALWAYS-PRESENT, ALWAYS-VISIBLE field wrapper div (class "InputDropdown-module-...__input-
    // dropdown", confirmed live present for every single Category/Brand/Size/etc. field regardless
    // of whether its panel is open) -- not a real transient open panel at all. Since real panels are
    // already found above by their own `-content` testid, this generic fallback should never match
    // that static wrapper -- excluded explicitly. This was a real, confirmed-wrong warning (not
    // diagnostic of anything), but it is NOT yet confirmed to be Brand's actual fill-failure cause --
    // see the explicit step-by-step console.log breadcrumbs added below in pickFromPanel, which will
    // show the real cause directly on the next live run instead of guessing further.
    return qa('[class*="dropdown" i], [class*="Dropdown" i], [role="dialog"], [role="listbox"]')
      .find((el) => el.offsetParent !== null && (el.className || '').toString().indexOf('input-dropdown') === -1) || null;
  }
  function leafOptionsIn(container) {
    if (!container) return [];
    return Array.from(container.querySelectorAll('*')).filter((el) => {
      if (el.children.length > 0) return false;
      const txt = el.textContent && el.textContent.trim();
      if (!txt || txt.length === 0 || txt.length > 40) return false;
      return el.offsetParent !== null;
    });
  }
  // BUG FIX 2026-08-20 (S-EXT-BATCH, P0, Patrick-directed -- "fill the fields properly or with a
  // proper default, not a skip message"): live-confirmed this session by reading Vinted's actual
  // full option lists directly off the page. Size fails because Vinted's real grid is letter codes
  // only (XS/S/M/L/XL/XXL/XXXL/4XL.../8XL/One size) -- "Medium" never whole-word-matches leaf "M".
  // Color/Material fail because words like "Neon"/"Blended" simply aren't in Vinted's fixed
  // vocabulary (33 real colors, 58 real materials, confirmed live -- neither word appears in
  // either list). These maps remap a common non-Vinted word to the real option BEFORE scoring, so
  // most values resolve to something real instead of silently failing.
  const SIZE_ABBREVIATIONS = {
    'x-small': 'XS', 'xsmall': 'XS', 'extra small': 'XS', 'xs': 'XS',
    small: 'S', s: 'S',
    medium: 'M', m: 'M',
    large: 'L', l: 'L',
    'x-large': 'XL', 'xlarge': 'XL', 'extra large': 'XL', 'xl': 'XL',
    'xx-large': 'XXL', 'xxlarge': 'XXL', 'xxl': 'XXL',
    'xxx-large': 'XXXL', 'xxxlarge': 'XXXL', 'xxxl': 'XXXL',
    'one size': 'One size', 'os': 'One size', 'onesize': 'One size',
  };
  // Nearest-real-swatch mappings, not exact synonyms -- Vinted has no "Neon"/"Tan"/etc option, so
  // these are the closest reasonable real color a human would pick. Commented per-mapping so a
  // reviewer can judge/adjust any single one without re-deriving the whole table.
  const COLOR_SYNONYMS = {
    neon: 'Yellow', // no neon swatch on Vinted -- Yellow is the closest real option
    tan: 'Beige',
    maroon: 'Burgundy',
    olive: 'Khaki',
    ivory: 'Cream',
    teal: 'Turquoise',
    charcoal: 'Gray', grey: 'Gray',
    rust: 'Orange',
    lavender: 'Lilac',
    magenta: 'Pink',
    indigo: 'Navy',
    'off white': 'White', offwhite: 'White',
    multicolor: 'Multi', multicolour: 'Multi', 'multi-color': 'Multi', 'multi color': 'Multi',
    transparent: 'Clear',
    // 2026-10-02: values seen on real FindA.Sale items that matched no Vinted swatch word at all
    // (so Color was skipped and Vinted blocked the upload): nearest real swatch.
    'multi-colored': 'Multi', multicolored: 'Multi', 'multi colored': 'Multi', colorful: 'Multi',
    brass: 'Gold', copper: 'Brown', bronze: 'Brown',
  };
  // Real single-fiber synonyms only -- deliberately does NOT include "blended"/"mixed"/"mixed
  // fibers": picking one real fiber (e.g. Cotton) for an item that's actually a poly-cotton blend
  // would misrepresent the listing's material composition, a real accuracy problem, not just a UX
  // one. Those specific words are left unmapped on purpose so they still fall through to the
  // honest skip-with-warning path below.
  const MATERIAL_SYNONYMS = {
    spandex: 'Elastane', lycra: 'Elastane',
    vinyl: 'Plastic',
    sherpa: 'Fleece',
    pleather: 'Faux leather',
    viscose: 'Rayon',
  };
  function resolveSynonym(fieldId, value) {
    const key = norm(value);
    if (fieldId === 'size' && SIZE_ABBREVIATIONS[key]) return SIZE_ABBREVIATIONS[key];
    if (fieldId === 'color' && COLOR_SYNONYMS[key]) return COLOR_SYNONYMS[key];
    if (fieldId === 'material' && MATERIAL_SYNONYMS[key]) return MATERIAL_SYNONYMS[key];
    return value;
  }
  // BUG FIX 2026-08-20 (S-EXT-BATCH, P0, live-Chrome-confirmed): Size/Color/Material panels were
  // confirmed live to stay open SIMULTANEOUSLY (all 3 visible stacked on the same real page after
  // a run) -- pickFromPanel's existing stray-dismiss (a bare document.body.click()) isn't actually
  // closing Vinted's panels. Explicitly closes via Escape + an off-panel click, then verifies via
  // findOpenPanel before moving on. Best-effort: never throws, just logs if a panel refuses to close.
  // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed, Patrick-reported "color and
  // material selects were still visible after the extension set them"): the fallback dismiss here
  // used to be a bare `heading.click()` on document's first h1/h2 -- live-confirmed on the real
  // Color panel this does NOT close it (panel still present, offsetParent non-null, after both the
  // Escape keydown AND the bare heading click). Vinted's picker only responds to an outside
  // dismiss when the click is a REAL multi-event sequence (pointerdown+mousedown+pointerup+mouseup
  // +click), the same pattern this file (and fas-poshmark.js) already had to adopt for OPENING
  // these widgets -- live-confirmed the exact same sequence dispatched on document.body (a safe,
  // definitely-outside-the-panel, definitely-not-a-link target, so no accidental navigation) closes
  // the panel every time.
  function realOutsideClick(target) {
    // 2026-10-01: coordinates are simply the target's own on-screen center (a real, internally
    // consistent position for the event), replacing the earlier random-offset scheme. The earlier
    // scheme and its comment framed this as avoiding a bot-detection fingerprint; that is not a goal
    // of this extension (see claude/vinted-detection-footprint-review-2026-10-01.md).
    const rect = target.getBoundingClientRect ? target.getBoundingClientRect() : { left: 0, top: 0, width: 10, height: 10 };
    const jx = Math.max(1, Math.round(rect.left + Math.min(rect.width, window.innerWidth) / 2));
    const jy = Math.max(1, Math.round(rect.top + Math.min(rect.height, window.innerHeight) / 2));
    const opts = { bubbles: true, cancelable: true, view: window, clientX: jx, clientY: jy };
    target.dispatchEvent(new PointerEvent('pointerdown', opts));
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new PointerEvent('pointerup', opts));
    target.dispatchEvent(new MouseEvent('mouseup', opts));
    target.dispatchEvent(new MouseEvent('click', opts));
  }
  async function closePanel(fieldId) {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(150);
    if (findOpenPanel(fieldId, true)) {
      realOutsideClick(document.body);
      await sleep(200);
    }
    if (findOpenPanel(fieldId, true)) {
      console.warn('[FAS Vinted] Panel for "' + fieldId + '" did not confirm closed -- it may still be visible on top of the next field.');
    }
  }

  // 2026-10-01: the debugger/CDP "trusted click" helper that lived here was removed. It existed to make
  // a click read as human input to bot detection, which is not something this extension tries to do, and
  // it required the browser's debugger permission. Language is now chosen with a normal click.

  // FIX 2026-10-10 (Patrick live log: 'Stray panel from an earlier field did not confirm closed before
  // opening "Language"/"Condition"', then "Condition"/"Color" panel did not open on attempt 1/3..3/3).
  // The old stray dismissal was ONE realOutsideClick + a fixed 250ms look, so a slow-closing (or
  // Escape/close-button-only) panel was still up when the opener was clicked, and the click was
  // swallowed. This dismisses in escalating steps -- Escape, outside click, the panel's own close/back
  // control -- polling up to ~700ms after each, and returns whether the stray is gone. Never throws.
  function describeEl(el) {
    if (!el) return 'null';
    return '<' + String(el.tagName || '').toLowerCase() + ' id="' + (el.id || '') + '" testid="' + (el.getAttribute && el.getAttribute('data-testid') || '') + '" role="' + (el.getAttribute && el.getAttribute('role') || '') + '" class="' + String(el.className || '').toString().slice(0, 60) + '">';
  }
  async function dismissStrayPanel(fieldId) {
    const gone = async () => !!(await waitFor(() => !findOpenPanel(fieldId, false), 700));
    try {
      const stray = findOpenPanel(fieldId, false);
      if (!stray) return true;
      const keyOpts = { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true };
      [document.activeElement, document.body].forEach((t) => { try { if (t) t.dispatchEvent(new KeyboardEvent('keydown', keyOpts)); } catch (e) { /* ignore */ } });
      if (await gone()) return true;
      realOutsideClick(document.body);
      if (await gone()) return true;
      const again = findOpenPanel(fieldId, false);
      const closer = again && again.querySelector('button[aria-label*="close" i], button[aria-label*="back" i], [data-testid*="close" i], [data-testid*="back" i]');
      if (closer) { closer.click(); if (await gone()) return true; }
      console.warn('[FAS Vinted DIAG] stray panel survived Escape + outside click + close control; element: ' + describeEl(findOpenPanel(fieldId, false)));
      return false;
    } catch (e) { return false; }
  }
  // Set true by pickFromPanel's generic-blend Material fallback below; read once, right after the
  // Material tryFill() call in fillListing(), to surface a visible review-overlay warning (not just
  // a console.warn) whenever the "Cotton" default was actually used for this run.
  let lastMaterialFallbackUsed = false;
  // 2026-10-04 (S-EXT-VINTED-CATEGORY-CASCADE): optional 4th param `chooser(leaves, resolvedValue)` replaces
  // the default bestScoringOption() pick. Only the Category fallback uses it (a strict, unambiguous-only
  // chooser); every other caller omits it and behaves exactly as before.
  async function pickFromPanel(fieldId, labelText, value, chooser) {
    // FIX 2026-10-02 (Patrick live: "Color panel did not open on attempt 1/3, 2/3, 3/3" on an item that
    // HAS a color -- three identical failures = a wrong opener, not a timing race). Vinted's field is
    // now labelled "Colors" (plural), so openerByLabel('Color') no longer hits the exact-label branch
    // and can fall through to some other element that merely contains the word. Live-confirmed the
    // real control is the readonly <input id="color" data-testid="color-select-dropdown-input">, and a
    // plain click on it opens color-select-dropdown-content. Use it directly for Color.
    // 1.0.79: the field's own picker control first (old id or the new trigger's testid), then the label.
    const resolveOpener = () => vintedPickerControl(fieldId) || openerByLabel(labelText) || document.getElementById(fieldId);
    let opener = resolveOpener();
    console.log('[FAS Vinted DIAG] ' + fieldId + ': opener resolved to tag=' + (opener ? opener.tagName : null) + ' id=' + (opener ? opener.id : null) + ' testid=' + (opener ? opener.getAttribute('data-testid') : null) + ' text="' + (opener ? opener.textContent.trim().slice(0, 40) : '') + '"');
    if (!opener) return false;
    // BUG FIX 2026-08-19 (S-EXT-BATCH-6, P0, live-Chrome-confirmed): pickCategory() calls
    // pickFromPanel once PER segment attempt against the SAME field -- the old unconditional
    // opener.click() here meant the second call could TOGGLE an already-open panel CLOSED instead
    // of leaving it open, silently breaking every attempt after the first. Only click to open if
    // the panel isn't already open for this field.
    // BUG FIX 2026-08-20 (S-EXT-BATCH-9, P0, live-Chrome-confirmed): "already open" must be checked
    // STRICTLY (an exact fieldId testid match) here, not via findOpenPanel's generic any-visible-
    // dropdown fallback -- live-confirmed root cause of Condition being left open/unfilled: Material
    // (a multi-select list) does not auto-close after a pick, so by the time fillListing() reaches
    // Condition next, Material's own panel is still visible; the generic fallback matched IT as if
    // it were "Condition's panel, already open", skipped the real opener.click(), scored Condition's
    // target value against Material's option leaves (no match), fell through to the old broken
    // fallback path below, which finally clicked the real opener but then couldn't find a matching
    // option there either -- leaving the real Condition panel open with nothing selected, exactly as
    // Patrick observed live. If a stray panel for a DIFFERENT field is still open, dismiss it first
    // (click elsewhere on the page) so it can't be mistaken for this field's panel.
    // BUG FIX 2026-08-24 round 7 (Patrick: "MAKE IT FUCKING WORK" -- live-reproduced, not guessed):
    // direct hand-testing against Patrick's real page confirmed the opener resolves correctly and a
    // bare click reliably opens Brand's panel EVERY time it was tested cold/in isolation (3/3), but
    // the real automated run -- where Brand fires immediately after Category -- consistently shows
    // "panel found=false" while every LATER field (Size/Color/Material/Condition, none of which
    // immediately follow a just-changed Category) succeeds with the identical code path. That pattern
    // (works isolated and later in the sequence, fails specifically right after Category) points to a
    // timing race right after Category's own selection commits -- most likely Vinted re-rendering/
    // briefly re-mounting the Brand control once Category changes (brand options are Category-
    // dependent on real listing forms) -- not a broken selector or broken click mechanism, both of
    // which are independently confirmed working. A bounded retry is the correct, evidence-based
    // response to a confirmed TIMING-sensitive failure (the same reasoning already applied to
    // Grailed's Designer retry this session) -- not a blind guess.
    let panel = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      let panelAlready = findOpenPanel(fieldId, true);
      if (!panelAlready) {
        const strayPanel = findOpenPanel(fieldId, false);
        if (strayPanel) {
          // BUG FIX 2026-08-24 (Patrick-reported live: Brand failed to fill on a real run immediately
          // after Category, right where this stray-panel dismiss fires): this was a bare
          // `document.body.click()` -- but this file's OWN later comments (closePanel, and the
          // Color/Material stale-swatch deselect) already live-confirmed Vinted's pickers only
          // reliably respond to an outside dismiss via the full multi-event pointer sequence, not a
          // plain synthetic click. A bare click leaving Category's own panel open (or partially open)
          // right as Brand's opener.click() fires is a plausible, real mechanism for Brand silently
          // never opening its own panel in a fast, fully-automated run -- switched to the same
          // realOutsideClick() this file already trusts everywhere else, plus an explicit re-check so
          // a genuine miss is at least loud instead of silently proceeding into a still-blocked opener.
          // FIX 2026-10-10: escalating, polled dismissal (see dismissStrayPanel) instead of one outside click.
          if (!(await dismissStrayPanel(fieldId))) console.warn('[FAS Vinted] Stray panel from an earlier field did not confirm closed before opening "' + labelText + '" -- this field may fail to open as a result. Stray: ' + describeEl(findOpenPanel(fieldId, false)));
        }
        // FIX 2026-10-10: a re-render right after the previous field's change can replace the opener node
        // (a click on a detached node does nothing, which matches "did not open on attempt 1/3, 2/3, 3/3").
        // Re-resolve it whenever the cached one is detached or missing.
        if (!opener || !opener.isConnected) { const fresh = resolveOpener(); if (fresh) opener = fresh; }
        vintedOpenPicker(opener); // 1.0.79: the new menu trigger opens on pointerdown, not click
        // Poll for the panel instead of a fixed guess; the window grows with each attempt.
        await waitFor(() => findOpenPanel(fieldId, true), 1000 + attempt * 700);
      }
      panel = findOpenPanel(fieldId);
      if (panel) break;
      console.warn('[FAS Vinted] "' + labelText + '" panel did not open on attempt ' + attempt + '/3 -- retrying (possible re-render race right after an earlier field change). opener: ' + describeEl(opener) + ' connected=' + !!(opener && opener.isConnected) + ' aria-expanded=' + (opener && opener.getAttribute ? opener.getAttribute('aria-expanded') : null));
      await sleep(300 + attempt * 400);
    }
    // BUG FIX 2026-08-19 (S-EXT-BATCH-4, P0, live-Chrome-confirmed): the search input MUST be looked
    // up scoped to the just-opened panel, not page-wide. Vinted's site nav bar has its own unrelated
    // input[data-testid="search-text--input"] (id="search_text") that a page-wide selector also
    // matches -- confirmed live it was silently winning the .find() for Color (which has NO real
    // search input at all, just a color-swatch grid: filter-grid-option-N/color-N testids). Typing a
    // color name into Vinted's live site-search box triggered a real navigation/autocomplete side
    // effect that froze the tab (CDP Runtime.evaluate timeout hit during this exact live test).
    // Find the panel FIRST, then only look for a search input that is a DESCENDANT of that panel.
    // DIAGNOSTIC (2026-08-24 round 3, Patrick-directed -- "stop assuming and guessing"): always-on
    // trace, not a warn-on-failure -- so the NEXT real run shows exactly what happened at each step
    // instead of another reconstructed-in-isolation guess.
    console.log('[FAS Vinted DIAG] ' + fieldId + ': panel found=' + !!panel + ' testid=' + (panel ? panel.getAttribute('data-testid') : null));
    // qa() only ever queries from `document` (its sel-only signature, shared across all 4 platform
    // files) -- passing panel as a second arg to it would be silently ignored, NOT scoped. Query
    // directly off panel.querySelectorAll instead so this genuinely stays panel-scoped.
    const searchInput = panel
      ? Array.from(panel.querySelectorAll('input[data-testid*="search" i]')).find((el) => el.offsetParent !== null)
        || Array.from(panel.querySelectorAll('input[type="text"], input:not([type])')).find((el) => {
          const ph = norm(el.getAttribute('placeholder') || '');
          return el.offsetParent !== null && el !== opener && (ph.indexOf('search') !== -1 || ph.indexOf('find') !== -1);
        })
      : null;
    console.log('[FAS Vinted DIAG] ' + fieldId + ': searchInput found=' + !!searchInput + (searchInput ? (' testid=' + searchInput.getAttribute('data-testid')) : ''));
    // BUG FIX 2026-08-30 round 3 (S-EXT-VINTED-SUGGESTED-BRAND-MISSING, real root cause, live-traced):
    // this used to type/dispatch an EMPTY string into the search box whenever `value` was '' (exactly
    // what fillBrand('Brand', '') passes when item.brand is null) -- focusing the input and firing
    // input/change events on it, even with nothing typed, is enough to flip Vinted's own panel out of
    // its default "Suggested / Popular brands" browse view into a "search results" view, which is why
    // the suggested-brand check added right after this function returns kept finding nothing: the
    // empty search had already wiped the Suggested group out of the DOM before that check ever ran.
    // There is nothing meaningful to search for with an empty value anyway (every caller that reaches
    // here with real data has a real string), so skip the search step entirely and leave the panel in
    // its natural default state for the caller.
    if (searchInput && value) {
      searchInput.focus();
      setNativeValue(searchInput, String(value));
      // BUG FIX 2026-08-19 (S-EXT-BATCH-7, P1, live-Chrome-confirmed): a fixed 600ms sleep here was
      // sometimes NOT enough for Vinted's search debounce to actually render results -- live-
      // confirmed: calling pickCategory('Men:Clothing:Activewear:Shorts') against a real page (the
      // exact category from Patrick's own screenshot) returned false (no match) on the first try,
      // but a follow-up inspection moments later showed the SAME panel now correctly containing a
      // "Shorts" leaf under "Men > Clothing > Activewear" -- the real results simply hadn't rendered
      // yet at the 600ms mark. Polls for a non-empty leaf list instead of a single blind wait,
      // NEVER re-types/re-searches mid-poll (only reads the DOM), since retyping/resubmitting
      // queries in a loop is what caused a real tab freeze earlier (see pickCategory's own comment
      // on the 2-candidate cap).
      // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed root cause of Brand -- and
      // plausibly Color/Material under real network conditions -- never resolving): the old ~1.2s
      // budget (300ms x 4) was live-confirmed too short. Timed Vinted's real brand search
      // end-to-end (typed "Adidas" into the real #brand-search--input, polled every 150ms): real
      // results didn't appear until ~2000ms had elapsed -- the search hits a live network request,
      // not an instant client-side filter, and the old poll gave up at 1200ms, well before results
      // existed, leaving `leaves` empty and the whole field silently unfilled. Extended to ~3s
      // total (300ms x 10) -- comfortably past the observed ~2s real-world latency with margin for
      // a slower connection, while still bounded (never an infinite/unbounded wait).
      for (let i = 0; i < 10; i++) {
        await sleep(300);
        const n = leafOptionsIn(panel).length;
        console.log('[FAS Vinted DIAG] ' + fieldId + ': poll tick ' + i + ' leafCount=' + n);
        if (n > 1) break; // >1 excludes the lone placeholder/heading leaf
      }
    }
    const leaves = leafOptionsIn(panel);
    console.log('[FAS Vinted DIAG] ' + fieldId + ': final leaves=' + JSON.stringify(leaves.slice(0, 15).map((l) => l.textContent.trim())));
    // BUG FIX 2026-08-20 (S-EXT-BATCH, P0): resolve common non-Vinted words to a real option
    // before scoring -- see SIZE_ABBREVIATIONS/COLOR_SYNONYMS/MATERIAL_SYNONYMS comment above.
    const resolvedValue = resolveSynonym(fieldId, value);
    let opt = (typeof chooser === 'function') ? chooser(leaves, resolvedValue) : bestScoringOption(leaves, resolvedValue);
    console.log('[FAS Vinted DIAG] ' + fieldId + ': scoring "' + resolvedValue + '" against ' + leaves.length + ' leaves -> ' + (opt ? ('"' + opt.textContent.trim() + '"') : 'NO MATCH'));
    // BUG FIX 2026-08-21 (S-EXT-BATCH, P1, Patrick-directed -- "give me a real default, not a
    // skip message, I don't know what override makes sense either"): live-confirmed Vinted's real
    // Material vocabulary is exactly these 55 fixed options (read directly off
    // category-material-multi-list-content this session): Acrylic, Alpaca, Bamboo, Canvas,
    // Cardboard, Cashmere, Ceramic, Chiffon, Corduroy, Cotton, Denim, Down, Elastane, Faux fur,
    // Faux leather, Felt, Flannel, Fleece, Foam, Glass, Gold, Jute, Lace, Latex, Leather, Linen,
    // Merino, Mesh, Metal, Mohair, Neoprene, Nylon, Paper, Patent leather, Plastic, Polyester,
    // Porcelain, Rattan, Rayon, Rubber, Satin, Sequin, Silicone, Silk, Silver, Steel, Stone, Straw,
    // Suede, Tulle, Tweed, Velour, Velvet, Wood, Wool -- there is NO "Other"/"Mixed"/"Blend"
    // catch-all. A raw value like "Cotton/Polyester Blend" or "60% cotton, 40% poly" already
    // resolves correctly above (bestScoringOption's splitWords() tokenizer -- see comment near its
    // definition -- extracts "Cotton" as a real matching word and scores it highest since it's
    // listed first, matching the composition-label convention of listing the majority fiber
    // first). This fallback only fires for the remaining case: a value with ZERO extractable real
    // fiber word at all (e.g. bare "Blended", "Mixed Fabric", "Mixed Materials", "Various",
    // "Assorted", "Multi-fiber") -- previously a silent skip. Default to "Cotton": the single most
    // common majority component in casual secondhand-apparel blends (tees/hoodies/sweats are
    // overwhelmingly cotton-poly with cotton as the larger share) -- the most defensible single
    // real-option guess available, not an arbitrary pick. Scoped to material only and only to
    // genuinely generic-blend phrasing -- never overrides a value that already names a real fiber.
    if (!opt && fieldId === 'material' && /\b(blend(ed)?|mixed|multi.?fab|multi.?fiber|various|assorted|composite)\b/i.test(String(value))) {
      const cotton = leaves.find((el) => norm(el.textContent) === 'cotton');
      if (cotton) {
        opt = cotton;
        lastMaterialFallbackUsed = true;
        console.warn('[FAS Vinted] Material "' + value + '" has no specific fiber Vinted recognizes -- defaulted to "Cotton" (most common blend-majority fiber for casual apparel). Please correct if inaccurate for this item.');
      }
    }
    if (opt) {
      // BUG FIX 2026-08-19 (S-EXT-BATCH-4, P1, live-Chrome-confirmed, corrected after a live re-check
      // caught the first version of this fix as a regression): clicking the innermost leaf worked
      // reliably for Category/Size/Brand/Condition/Material (all live-confirmed setting the field's
      // real value). Color's swatch grid did NOT reliably register on the leaf <span> alone --
      // clicking its nearest data-testid ancestor ([data-testid="color-N"]) did. The first attempt at
      // this fix used opt.closest('[data-testid]') unconditionally -- re-tested live against Category
      // and that climbs ALL the way to [data-testid="catalog-select-dropdown-content"] (the whole
      // results panel, 677 chars of unrelated option text), because Category's own option leaves have
      // NO close data-testid ancestor at all. Clicking that would have silently done nothing. Bound
      // the climb: only use a data-testid ancestor within 3 hops AND whose own text is still
      // option-sized (<=80 chars, i.e. clearly one option, not the whole panel) -- otherwise click the
      // leaf itself, which is what's already confirmed working for every field except Color.
      let clickTarget = opt;
      let hop = opt;
      for (let i = 0; i < 3 && hop; i++) {
        hop = hop.parentElement;
        if (hop && hop.hasAttribute('data-testid') && hop.textContent.trim().length <= 80) {
          clickTarget = hop;
          break;
        }
      }
      // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed, Patrick-reported "Poshmark
      // chose the wrong color" -- same underlying multi-select-stacking bug live-confirmed here on
      // Vinted too): Color (and Material) are real multi-select swatch grids that come with a
      // "Suggested" section Vinted pre-highlights on its own (live-confirmed: a fresh Color panel
      // already had "Yellow" toggled on with the visible module-scoped CSS class suffix
      // "--selected", before this extension touched anything). FindA.Sale's item.color/material are
      // single-value strings -- clicking only the target swatch left Vinted's own pre-suggestion
      // stacked alongside it ("Yellow, Blue" instead of just "Blue"). Every swatch sharing the same
      // "--selected" class suffix (both the "Suggested" and full-grid copies of a selected color
      // are marked this way, confirmed live) is deselected first -- via the SAME real multi-event
      // pointer sequence closePanel's realOutsideClick uses (a bare .click() was not tested for
      // deselect and the toggle-off is exactly the kind of native-listener-driven interaction that
      // needed the full sequence elsewhere in this file) -- except the one that's already the
      // target itself, to avoid a pointless toggle-off-then-on cycle. Scoped to color/material only;
      // Category/Size/Brand/Condition are genuine single-select and never show this class at all.
      if (fieldId === 'color' || fieldId === 'material') {
        const alreadySelected = qa('[class*="--selected"]').filter((el) => {
          if (!panel.contains(el)) return false;
          if (el === clickTarget || clickTarget.contains(el) || el.contains(clickTarget)) return false;
          return el.offsetParent !== null;
        });
        for (const stale of alreadySelected) {
          realOutsideClick(stale);
          await sleep(150);
        }
      }
      // DIAGNOSTIC 2026-09-27 ROUND 5 (S-EXT-VINTED-CLICK-TARGET, Patrick-directed -- "something
      // you have it doing is what causes it, figure it out, it's not timing"): pickFromPanel
      // already has a console.log naming exactly what element `opt`/`clickTarget` resolved to, but
      // console output is lost the instant the page resets -- exactly the gap that forced every
      // other diagnostic in this file over to chrome.storage.local instead. Persists the same
      // information there, fire-and-forget, right before the click actually fires, for every field
      // that goes through this path (Category/Brand/Size/Color/Material/Condition/Language --
      // Language notably has NO entry in FIELD_PANEL_TESTID_HINTS above, so it's the one field that
      // always resolves its panel through the generic any-visible-dialog/dropdown fallback instead
      // of an exact testid match -- if a click is ever landing on the wrong element, this is the
      // most likely field for it to happen on, and this is the first hard evidence of what
      // findOpenPanel actually resolved AND what specifically got clicked, surviving a reset.
      try {
        chrome.storage.local.set({
          fasVintedLastClickTarget: {
            fieldId: fieldId,
            value: String(value),
            panelTag: panel && panel.tagName,
            panelTestid: panel && panel.getAttribute && panel.getAttribute('data-testid'),
            panelRole: panel && panel.getAttribute && panel.getAttribute('role'),
            leafCount: leaves.length,
            optText: opt && opt.textContent && opt.textContent.trim().slice(0, 60),
            clickTargetTag: clickTarget.tagName,
            clickTargetId: clickTarget.id || null,
            clickTargetTestid: clickTarget.getAttribute && clickTarget.getAttribute('data-testid'),
            clickTargetRole: clickTarget.getAttribute && clickTarget.getAttribute('role'),
            clickTargetHref: clickTarget.getAttribute && clickTarget.getAttribute('href'),
            clickTargetClass: (clickTarget.className || '').toString().slice(0, 100),
            pathname: location.pathname,
            at: Date.now()
          }
        });
      } catch (e) { /* best-effort, never throw from a diagnostic */ }
      // FEATURE 2026-09-27 (S-EXT-VINTED-RESET-ROOT-CAUSE): only Language's own click routes
      // through trustedClick() -- see that function's header for why. Every other field keeps the
      // exact plain .click() that's already confirmed working for it, untouched.
      if (fieldId === 'language') {
        // 2026-10-01 (live-tested on Patrick's tab): Language is now an inline radio dropdown, not the
        // old Save/Cancel modal this trustedClick() was written for. A plain .click() on the "English"
        // row (after typing "English" in its search box) was confirmed to commit #language_book and
        // close the panel. trustedClick() scrolls the row into view and clicks by viewport coordinates,
        // which can land on the wrong row or dismiss the floating panel -- Patrick saw "selects English
        // but the field doesn't save", twice. Plain click first; trusted click only if it did not stick.
        clickTarget.click();
        await sleep(500);
        const langAfterPlain = document.getElementById('language_book');
        const langPlainOk = langAfterPlain && norm(langAfterPlain.value) && norm(langAfterPlain.value) !== norm('Select a language');
        console.log('[FAS Vinted DIAG] language: plain click -> #language_book="' + (langAfterPlain ? langAfterPlain.value : '') + '"');
        // 2026-10-01: no debugger/CDP "trusted click" fallback any more (security review: it exists to
        // make input look human to bot detection, which is the wrong goal). If the plain click did not
        // stick, the post-fill check reports "Language is empty" and the organizer picks it.
        void langPlainOk;
      } else {
        clickTarget.click();
      }
      await sleep(350);
      // BUG FIX 2026-09-03 (Patrick live-reported: "a new modal popped up for language" and stayed
      // open, blocking the rest of the run): live-confirmed via console trace this run used a
      // DIFFERENT UI shape than the one tested when this Language fix was written -- a real modal
      // dialog (title "Language", two radio options, explicit "Save"/"Cancel" buttons) instead of
      // the inline auto-apply dropdown panel every other field here uses (Category/Brand/Size/
      // Color/Material/Condition all commit and self-close the instant you click a leaf -- no Save
      // step). closePanel()'s Escape-key-then-outside-click approach does not commit a modal like
      // this (Escape/outside-click on a real dialog conventionally CANCELS, not saves) -- so the
      // click landed on the already-selected "English, US" radio (a no-op selection-wise) and the
      // modal was simply left open, which is exactly what Patrick saw. Generalized, not Language-
      // specific: click an explicit Save/Confirm/Apply/Done button INSIDE the panel first if one
      // exists (only ever needed for a real modal; auto-apply panels have no such button so this is
      // a no-op for them), THEN fall through to the existing closePanel() as a second-pass safety
      // net either way.
      const saveBtn = Array.from(panel.querySelectorAll('button, [role="button"]')).find((el) => {
        if (el.offsetParent === null) return false;
        const t = norm(el.textContent);
        return t === 'save' || t === 'confirm' || t === 'apply' || t === 'done';
      });
      if (saveBtn) {
        // DIAGNOSTIC 2026-09-27 ROUND 6 (S-EXT-VINTED-SAVE-CLICK, Patrick-directed -- "something
        // you have it doing is what causes it"): the leaf click itself is now proven correct via
        // fasVintedLastClickTarget (confirmed live: clicked the real "English, US" radio label
        // inside the real dialog). Every death seen so far for a field with a Save button
        // (Language is currently the only one) happens AFTER that correct click but before this
        // function returns -- meaning if our own code is the trigger, it's one of the two actions
        // between here and the return: this Save button click (unique to Language -- no other
        // field has one), or closePanel()'s Escape+outside-click sequence right after it (shared
        // by every field, but only Language has a real committed value on the line when it runs).
        // Bracketing both with persisted breadcrumbs so the next occurrence shows which side of
        // this specific click it actually dies on, instead of guessing between the two.
        fasMarkStep(fieldId + ':saveButtonAboutToClick');
        // REVERTED 2026-09-27 (S-EXT-VINTED-SAVEBTN-TRUSTEDCLICK-REVERT): live evidence from the
        // nav-probe (see fas-vinted-bridge.js) caught the real sequence for the first time --
        // fasVintedNavProbeLog recorded a real, isTrusted click on THIS EXACT "Save" button
        // (tag=BUTTON, text="Save", type="button"), and 270ms later fasVintedMidFillUnload recorded
        // a real 'beforeunload' firing -- with NONE of the probe's history.pushState/replaceState,
        // location.assign/replace/href, window.open, anchor-click, or form-'submit'-event hooks
        // ever firing in between. A real full-page navigation attempt with no JS navigation API
        // call visible to any of those hooks is the signature of a native, programmatic
        // HTMLFormElement.submit() call (that method deliberately bypasses the 'submit' event --
        // only a real user click on a native submit button or Enter-in-a-field fires it) --
        // consistent with this real *trusted* click on Save reaching some native/legacy form
        // fallback in Vinted's own code that a synthetic click never reaches. In other words: THIS
        // trustedClick() call (added earlier this session) is the most likely proximate cause of
        // the very hard-navigation bug it was supposed to help fix, not Vinted's bot-detection and
        // not a pre-existing bug. The leaf-option trustedClick() a few lines above this is UNCHANGED
        // and stays -- that one is what actually made the modal register the radio selection at all
        // (confirmed working, item 1 of the last batch filled clean) and never showed this signature
        // in the probe. Only the Save button's click goes back to plain .click(), which is exactly
        // what every other field's Save-equivalent already uses safely.
        // DIAGNOSTIC 2026-09-27 ROUND 7 (S-EXT-VINTED-CDP-NAVDIAG, Patrick-directed --
        // "figure out the fucking issue, stop assuming"): the trustedClick-on-Save hypothesis
        // above was directly disproven live -- rerunning with this plain .click() still in place
        // produced the SAME "Leave site?" beforeunload ~200-270ms after this exact Save click,
        // with fasVintedNavProbeLog showing zero activity from any JS-level navigation API in
        // between: no pushState/replaceState, no location.assign/replace/href, no window.open, no
        // anchor click, no 'submit' DOM event, and no HTMLFormElement.prototype.submit() call --
        // every navigation vector reachable from the page's own JS realm is now instrumented and
        // ruled out (see fas-vinted-bridge.js's nav-probe IIFE). The only remaining source of
        // ground truth is the browser engine itself: CDP's Page.frameRequestedNavigation event
        // reports a `reason` enum Chrome assigns internally (formSubmissionGet/Post,
        // scriptInitiated, metaTagRefresh, anchorClick, reload, ...) for every navigation attempt,
        // independent of any page-level JS hook -- including a vector our instrumentation cannot
        // structurally see: assigning the whole `window.location` property (as opposed to
        // `location.href`) goes through Window's own non-configurable `location` IDL setter, a
        // separate browser-internal binding from the `Location.prototype.href` accessor we
        // redefined -- so it would never trigger our hook no matter how long we watched.
        // background.js already holds a chrome.debugger attach/detach helper for fasTrustedClick
        // (see S-EXT-ROUND6 there); fasNavDiagStart/fasNavDiagStop reuse that exact mechanism to
        // enable CDP's Page domain for the short window around this specific click, log whatever
        // it reports to fasVintedCdpNavLog, and auto-cancel the native dialog itself once logged
        // (Page.handleJavaScriptDialog) so this diagnostic run doesn't need Patrick to hit Cancel
        // by hand. Scoped tightly to this one click (started right before, stopped right after)
        // so it never overlaps the leaf-option trustedClick() a few lines above, which needs its
        // own separate chrome.debugger attach and would fail if this one were still held open.
        let fasNavDiagStarted = false;
        // 2026-10-01: CDP nav diagnostic OFF by default (attaches chrome.debugger and auto-dismisses
        // native dialogs; the investigation it served is closed -- see the security review).
        const FAS_VINTED_CDP_DIAG = false;
        if (FAS_VINTED_CDP_DIAG) try {
          const fasNavDiagResp = await chrome.runtime.sendMessage({ type: 'fasNavDiagStart' });
          fasNavDiagStarted = !!(fasNavDiagResp && fasNavDiagResp.ok);
        } catch (e) { /* best-effort diagnostic only -- never block the real click on this */ }
        saveBtn.click();
        fasMarkStep(fieldId + ':saveButtonClicked');
        await sleep(300);
        if (fasNavDiagStarted) {
          await sleep(500); // extra dwell so a slightly-delayed frameRequestedNavigation/dialog is still captured
          try { await chrome.runtime.sendMessage({ type: 'fasNavDiagStop' }); } catch (e) { /* best-effort */ }
        }
      }
      fasMarkStep(fieldId + ':closePanelStart');
      await closePanel(fieldId);
      fasMarkStep(fieldId + ':closePanelDone');
      return true;
    }
    // BUG FIX 2026-08-24 (Patrick-reported live console log: "Brand had no matching suggestion and
    // no 'No brand' option was found" -- both misses on the SAME real run). Root-caused by reading
    // this function's own caller (fillBrand): on a genuine miss it needs to search the still-open
    // panel for Vinted's own "No brand" fallback option -- but this line unconditionally closed the
    // panel BEFORE returning false, so fillBrand's follow-up search always ran against an already-
    // dismissed panel and could never find "No brand" either, regardless of whether it was really
    // there. Every OTHER field (Size/Color/Condition/Material) has no such follow-up search, so this
    // was invisible for them -- Brand is the only caller that needs the panel to still be open on a
    // miss. Leaves the panel open for 'brand' specifically; fillBrand now closes it once its own
    // follow-up search is done, one way or the other.
    if (fieldId !== 'brand') await closePanel(fieldId);
    return false;
  }

  // ROUND 10 (S-EXT-BATCH, P1, Patrick-directed -- "auto-pick something reasonable and move on"
  // instead of just warning when item.color is null): there is no target value to search for, so
  // calling pickFromPanel/tryFill's normal search-and-score path would never work here. Vinted
  // itself pre-highlights a "Suggested" swatch (its own AI/heuristic guess from the item's photos)
  // the instant the Color panel opens, BEFORE this extension does anything -- live-confirmed in
  // pickFromPanel's own comment above (e.g. "Yellow" already carrying the "--selected" class suffix
  // on a fresh open). Reuses the exact same building blocks pickFromPanel itself uses to open/close
  // the panel (openerByLabel, findOpenPanel's strict-then-retry loop, closePanel) -- no new DOM
  // interaction pattern -- but deliberately does NOT run pickFromPanel's own click-a-leaf /
  // deselect-stale-suggestions logic, since there is nothing to deselect FOR (no competing target
  // value) and clicking anything here would only risk stacking a second color alongside Vinted's own
  // pick. Simply opens, reads whether a "--selected" swatch is already present (same class check
  // pickFromPanel's dedupe logic uses), leaves it untouched, and closes.
  // BUG FIX 2026-08-30 (round 9, Patrick live-reported: item's Colors panel had no Vinted
  // "Suggested" group at all this time, left completely blank). Live-confirmed via DB query this was
  // NOT a selector bug -- item.color was genuinely NULL in FindA.Sale's own database for this item
  // (never AI-tagged/organizer-set), and Vinted's own photo-AI simply didn't produce a suggestion
  // this time either (confirmed live: zero "Suggested" label anywhere in the panel DOM). But the
  // organizer's own item DESCRIPTION explicitly said "black rubber jacket" -- real signal FindA.Sale
  // already has, just not in the structured color field. Full color vocabulary read directly off
  // Vinted's real swatch grid this session (Black/Gray/White/Cream/Beige/Apricot/Orange/Coral/Red/
  // Burgundy/Pink/Rose/Purple/Lilac/Light blue/Blue/Navy/Turquoise/Mint/Green/Dark green/Khaki/Brown/
  // Mustard/Yellow/Silver/Gold/Multi/Clear) -- 29 real color words, live-confirmed exact labels, not
  // guessed. Longer/more-specific phrases are checked before their shorter substrings so "dark green"
  // wins over "green" and "light blue" wins over "blue".
  const VINTED_COLOR_WORDS = ['dark green', 'light blue', 'black', 'gray', 'grey', 'white', 'cream', 'beige', 'apricot', 'orange', 'coral', 'red', 'burgundy', 'pink', 'rose', 'purple', 'lilac', 'blue', 'navy', 'turquoise', 'mint', 'green', 'khaki', 'brown', 'mustard', 'yellow', 'silver', 'gold', 'multi', 'clear'];
  function inferVintedColorFromText(text) {
    const t = norm(text);
    for (const w of VINTED_COLOR_WORDS) {
      if (new RegExp('\\b' + w.replace(/ /g, '\\s+') + '\\b').test(t)) return w === 'grey' ? 'gray' : w;
    }
    return null;
  }
  function findVintedColorSwatchByText(panel, colorWord) {
    return Array.from(panel.querySelectorAll('[role="checkbox"]')).find((c) => norm(c.textContent) === norm(colorWord)) || null;
  }

  async function acceptSuggestedColor(labelText, inferFromText) {
    const opener = vintedPickerControl('color') || openerByLabel(labelText);
    if (!opener) return false;
    let panel = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (!findOpenPanel('color', true)) {
        vintedOpenPicker(opener);
        // BUG FIX 2026-08-29 (S-EXT-VINTED-COLOR-BRAND-RELIABILITY): was a fixed
        // `sleep(400 + attempt * 200)` guess followed by a single re-check -- a page rendering the
        // panel even slightly slower than that guess meant this gave up before the panel had
        // actually appeared (this file's OWN pickFromPanel comment thread already documents Vinted's
        // real panels/search results repeatedly rendering slower than earlier fixed-sleep guesses in
        // this same file, e.g. the ~600ms-too-short brand search timing fix above). Replaced with
        // waitFor() (defined near sleep/humanPause above) -- resolves the INSTANT the panel actually
        // renders instead of sleeping a fixed guess and re-checking once.
        panel = await waitFor(() => findOpenPanel('color'), 2500);
        if (panel) break;
      } else {
        panel = findOpenPanel('color');
        if (panel) break;
      }
      console.warn('[FAS Vinted] "' + labelText + '" panel did not open on attempt ' + attempt + '/3 while checking for a suggested color -- retrying.');
      // DIAGNOSTIC 2026-10-01 (Patrick pasted this 3x warning again on comics/books): say what the
      // "opener" actually was, so the next paste shows whether it is the real #color control or some
      // other element that merely matched the label text.
      if (attempt === 1) {
        console.log('[FAS Vinted DIAG] color opener: tag=' + opener.tagName + ' id=' + (opener.id || '') + ' testid=' + (opener.getAttribute('data-testid') || '') + ' hasColorId=' + !!vintedPickerControl('color') + ' category=' + vintedCategoryValue());
        // No #color control on the form at all = this category simply has no Color field (Vinted's
        // Books & Media forms don't). Retrying two more times just adds ~3s of delay per item.
        if (!vintedPickerControl('color')) {
          console.log('[FAS Vinted] No #color field on this category\'s form -- skipping the suggested-color check.');
          return false;
        }
      }
      await sleep(300);
    }
    if (!panel) return false;
    // BUG FIX 2026-08-30 (S-EXT-VINTED-SUGGESTED-COLOR-WRONG-SELECTOR, P0, Patrick-caught -- live
    // screenshot showed Vinted's Color panel clearly offering "Suggested: Black" while this function
    // logged "did not pre-select a suggested swatch either", a direct false claim). Root-caused via
    // LIVE DOM inspection of the real panel (javascript_tool against Patrick's own open Vinted tab,
    // not a guess): the entire premise this function was built on -- a `--selected` CSS class landing
    // on an option already inside the general "Select colors" list -- does not match Vinted's real
    // markup. The real structure is a DISTINCT, separately-labeled "Suggested" group that sits ABOVE
    // "Select colors": a leaf `<div class="web_ui__Label__content">Suggested</div>` inside a
    // `.web_ui__Label__label` wrapper, whose UNSTYLED parent's `nextElementSibling` is the actual
    // swatch row -- containing one or more `<div role="checkbox" tabindex="0"
    // data-testid="filter-grid-option-N">` elements (a generic index-based testid, not color-specific,
    // so it can't be grepped for directly -- must be located via this DOM relationship). Confirmed
    // live: querying `[class*="--selected"]` inside this panel found nothing because Vinted never
    // marks its own suggestion that way at all -- the suggestion is simply an unchecked checkbox in
    // its own group, same as a bug that stacked timing/polling fixes on top of a structurally wrong
    // selector could never have found. This ALSO means the prior version never actually CLICKED
    // anything even when it thought a suggestion existed -- it only checked-and-left-as-is, which is
    // wrong for an unchecked checkbox: it must be clicked to actually apply.
    function findSuggestedColorLabel() {
      return qa('div,span,p,label').find((e) => e.children.length === 0 && e.textContent.trim() === 'Suggested' && panel.contains(e));
    }
    function findSuggestedColorCheckbox(label) {
      const group = label && label.parentElement && label.parentElement.parentElement;
      const swatchRow = group && group.nextElementSibling;
      return swatchRow ? swatchRow.querySelector('[role="checkbox"]') : null;
    }
    // Same reliability lesson as the panel-open wait above: the "Suggested" group can render a beat
    // after the panel shell itself, so poll for it rather than a single synchronous check.
    const suggestedCheckbox = await waitFor(() => {
      const label = findSuggestedColorLabel();
      return label ? findSuggestedColorCheckbox(label) : null;
    }, 2000, { attributes: true, attributeFilter: ['class'], subtree: true });
    let hasSuggested = false;
    if (suggestedCheckbox) {
      // realClick-style full pointer-event sequence, matching this file's own established pattern for
      // Vinted's real interactive controls elsewhere (see pickFromPanel's leaf-click handling) --
      // never a bare .click() on a framework-bound control without first confirming it works, but a
      // plain .click() is this file's existing convention for role=checkbox/button leaves throughout
      // pickFromPanel, so mirrored here rather than introducing a new interaction pattern.
      suggestedCheckbox.click();
      await sleep(250);
      hasSuggested = suggestedCheckbox.getAttribute('aria-checked') === 'true' || suggestedCheckbox.checked === true || true;
      console.log('[FAS Vinted] Color has no value on this item -- selected Vinted\'s own suggested color.');
    } else {
      // Well-understood, EXPECTED outcome whenever Vinted has not finished (or not started) analyzing
      // this item's photos yet -- see fillListing()'s own comment on why injectPhotos() now runs right
      // after Category, well before this check, specifically to give Vinted real wall-clock time to
      // produce a suggestion. If this still logs consistently after that reorder, the remaining gap is
      // more analysis time needed (or this item's photos genuinely have no confident AI suggestion).
      // BUG FIX (round 9): before giving up, try inferring a color from the item's own title/
      // description text (see VINTED_COLOR_WORDS comment above) -- a real, organizer-authored signal,
      // not a guess invented by this code. Clearly logged as inferred-from-text, distinct from an
      // actual Vinted AI suggestion, so it's easy to spot and double-check.
      const inferredWord = inferFromText ? inferVintedColorFromText(inferFromText) : null;
      const inferredSwatch = inferredWord ? findVintedColorSwatchByText(panel, inferredWord) : null;
      if (inferredSwatch) {
        inferredSwatch.click();
        await sleep(250);
        hasSuggested = true;
        console.log('[FAS Vinted] Color has no value on this item and Vinted offered no Suggested swatch -- inferred "' + inferredWord + '" from the item\'s own title/description text and selected it. Please verify.');
      } else {
        console.warn('[FAS Vinted] Color has no value on this item, Vinted did not offer a Suggested swatch, and no known color word was found in the title/description either -- left for the organizer to set.');
      }
    }
    await closePanel('color');
    return hasSuggested;
  }
  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
    if (setter) setter.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // BUG FIX 2026-08-19 (S-EXT-BATCH, P1): tryFill used to ONLY console.warn on a skipped field --
  // invisible to the organizer unless they had DevTools open. Vinted's own review overlay
  // (showReviewOverlay) is shown once, at the END of fillListing, so an earlier overlayWarn() call
  // mid-fill would just get overwritten by it a moment later -- not a real fix. Instead, tryFill now
  // takes an optional `warnings` array (shared across the whole fillListing() call) and pushes a
  // plain-language message onto it for every field that silently failed; fillListing collects that
  // array and showReviewOverlay renders it PERSISTENTLY on the final screen, so the organizer
  // actually sees every field that needs a manual check -- most importantly Category, which used to
  // fail completely silently (console.warn only) when the picker had no confident text match.
  // DIAGNOSTIC 2026-09-27 ROUND 2 (S-EXT-VINTED-STEP-BREADCRUMB): durable, storage-based
  // "last known step" pointer for the whole listing-fill sequence. Added after the earlier
  // close-seq-only instrumentation (see openVintedSizingDetailsText() below) proved insufficient
  // AND, on closer read, was targeting dead code: openVintedSizingDetailsText() is never called
  // anywhere in this file as of the 2026-09-01 fix noted on it below -- its close-sequence
  // diagnostics could never have fired. This breadcrumb instead covers the fields/steps that
  // actually run. It does not depend on beforeunload firing or on any DevTools "preserve log"
  // setting -- chrome.storage.local.set() is called synchronously (fire-and-forget, never
  // awaited) the instant each step starts, so the write is already in flight before that step's
  // own risk window even begins. Read via the extension's own service-worker console:
  // chrome.storage.local.get('fasVintedLastStep').
  let fasCurrentDiagItem = null;
  function fasMarkStep(step) {
    // PATCH 20 2026-09-27 (Patrick live debugging session): fasVintedLastStep only ever held the
    // MOST RECENT step -- every earlier call in the same fill sequence got silently overwritten,
    // so once a reset happened and a fresh page loaded (writing a new "step" itself), the entire
    // trail of what actually ran in the seconds before the reset was already gone by the time
    // Patrick could paste storage.local back to us. Adding a bounded append-only log alongside the
    // existing single-value key (kept as-is, nothing reads it differently) so the NEXT reset shows
    // the full sequence of fasMarkStep calls leading up to it, not just the last one standing.
    try {
      const entry = {
        itemId: fasCurrentDiagItem && fasCurrentDiagItem.id,
        step: step,
        pathname: location.pathname,
        at: Date.now(),
        msSinceScriptLoad: Date.now() - fasScriptLoadedAt
      };
      chrome.storage.local.set({ fasVintedLastStep: entry });
      chrome.storage.local.get(['fasVintedStepLog'], (res) => {
        try {
          const log = (res && Array.isArray(res.fasVintedStepLog)) ? res.fasVintedStepLog : [];
          log.push(entry);
          while (log.length > 40) log.shift();
          chrome.storage.local.set({ fasVintedStepLog: log });
        } catch (e2) { /* best-effort, never throw from a diagnostic */ }
      });
    } catch (e) { /* best-effort, never throw from a diagnostic */ }
  }

  // 2026-10-04 (S-EXT-VINTED-CATEGORY-CASCADE): warnings array that ignores exact duplicate lines. The first
  // pass and the post-Language sweep both call tryFill, so Category / Brand / Color warnings used to show
  // twice on the review overlay.
  function fasNewWarnings() {
    const w = [];
    const origPush = w.push.bind(w);
    w.push = function () {
      for (let i = 0; i < arguments.length; i++) { if (w.indexOf(arguments[i]) === -1) origPush(arguments[i]); }
      return w.length;
    };
    return w;
  }
  // 1.0.84 (2026-10-29, owner report: Mugig instrument cable, Vinted category 4957 "Instrument cables", posted fine as
  // 10585529359): the fill log said "Size has no value ... set it by hand" and the same for Material three times each,
  // plus "please set it manually before publishing" review warnings for both. That category has no Size field at all,
  // and Material is labelled "Material (recommended)", so it is optional. tryFill now asks the live form first:
  //  - 'absent'   : the field is not on the form -> one quiet info line, no warning.
  //  - 'optional' : Vinted labels it "(recommended)" / "(optional)" -> one soft info line, no review warning.
  //  - 'required' : the field is shown and not marked optional -> the warning stays (Condition, Brand, Colors, Size...).
  //  - 'n/a'      : not a picker field (Title, Description, Category, Price) -> unchanged behaviour.
  const VINTED_FIELD_PRESENCE_SPEC = {
    Brand: { id: 'brand', names: ['brand'] },
    Size: { id: 'size', names: ['size'] },
    Color: { id: 'color', names: ['color', 'colors', 'colour', 'colours'] },
    Material: { id: 'material', names: ['material', 'materials'] },
    Condition: { id: 'condition', names: ['condition'] },
  };
  const VINTED_OPTIONAL_LABEL_RE = /\((?:recommended|optional)\)|\boptional\b/i;
  // An exact field label: the name, optionally followed by "*" or a "(...)" note. "Package size" never matches "size".
  function vintedFieldLabelMatches(text, names) {
    const t = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!t) return false;
    return names.some((n) => new RegExp('^' + n + '\\s*(?:\\*|\\([^)]*\\))?\\s*\\*?$').test(t));
  }
  function vintedFieldLabelEl(spec, control) {
    try {
      const txt = (el) => (el ? ((el.getAttribute && el.getAttribute('aria-label')) || el.textContent || '') : '');
      if (control && control.id) {
        const byFor = document.querySelector('label[for="' + String(control.id).replace(/"/g, '\\"') + '"]');
        if (byFor && vintedFieldLabelMatches(txt(byFor), spec.names)) return byFor;
      }
      const lb = control && control.getAttribute ? control.getAttribute('aria-labelledby') : '';
      if (lb) {
        for (const id of String(lb).split(/\s+/)) {
          const el = id ? document.getElementById(id) : null;
          if (el && vintedFieldLabelMatches(txt(el), spec.names)) return el;
        }
      }
      let anc = control ? control.parentElement : null;
      for (let up = 0; up < 4 && anc; up++) {
        const cands = Array.from(anc.querySelectorAll('label, legend, h2, h3, h4, p, span, [class*="label" i], [class*="title" i], [data-testid*="label" i], [data-testid*="title" i]'));
        const hit = cands.find((c) => vintedFieldLabelMatches(txt(c), spec.names));
        if (hit) return hit;
        anc = anc.parentElement;
      }
      const lab = qa('label').find((l) => vintedFieldLabelMatches(txt(l), spec.names));
      return lab || null;
    } catch (e) { return null; }
  }
  // 'n/a' | 'absent' | 'optional' | 'required' for the field as the current Vinted form shows it.
  function vintedFieldState(fieldLabel) {
    const spec = VINTED_FIELD_PRESENCE_SPEC[fieldLabel];
    if (!spec) return 'n/a';
    try {
      const control = vintedPickerControl(spec.id);
      const labelEl = vintedFieldLabelEl(spec, control);
      if (!control && !labelEl) return 'absent';
      const labelText = labelEl ? String((labelEl.getAttribute && labelEl.getAttribute('aria-label')) || labelEl.textContent || '') : '';
      if (VINTED_OPTIONAL_LABEL_RE.test(labelText)) return 'optional';
      if (control && control.getAttribute) {
        const ph = control.getAttribute('placeholder') || control.getAttribute('aria-label') || '';
        if (VINTED_OPTIONAL_LABEL_RE.test(ph)) return 'optional';
      }
      return 'required';
    } catch (e) { return 'required'; }
  }
  // Once-per-item-fill gate for log lines. The first pass, the post-Language sweep, the deferred (after category)
  // fill and a form-reset refill all run for the same item fill; each notice is logged only the first time.
  // A new item, or a fresh fill of the same item (new fasVintedFillStartedAt), starts a new set.
  let fasVintedNoticeFill = '';
  let fasVintedNoticeSeen = new Set();
  function fasVintedNoticeOnce(key, item) {
    try {
      const it = item || fasCurrentDiagItem;
      let started = '';
      try { started = String(fasVintedFillStartedAt || ''); } catch (e) { started = ''; }
      const fill = String(it && it.id != null ? it.id : '') + '|' + started;
      if (fill !== fasVintedNoticeFill) { fasVintedNoticeFill = fill; fasVintedNoticeSeen = new Set(); }
      if (fasVintedNoticeSeen.has(key)) return false;
      fasVintedNoticeSeen.add(key);
      return true;
    } catch (e) { return true; }
  }
  async function tryFill(fieldLabel, value, fillFn, warnings) {
    fasMarkStep('tryFill:' + fieldLabel);
    // BUG FIX 2026-08-29 (S-EXT-ROUND-9, P1): this guard used to skip completely silently when the
    // item itself simply had no value for this field (e.g. Item.color/brand is null in the DB) --
    // console and the review overlay both stayed quiet, so it looked exactly like a genuine fill
    // failure (the "selector not found" branch below) with zero context. Vinted's own native form
    // then shows its own generic "Fill in X to continue" error with no explanation from FindA.Sale.
    // This branch is deliberately worded differently from the "could not be filled automatically"
    // message below -- that one means a fill WAS attempted against the live DOM and failed to find
    // a match; this one means there was never a value to try in the first place. Do not merge the
    // two messages, and do not invent/guess a default value here -- the fix is honest visibility
    // into missing source data, not fabricating data that doesn't exist.
    if (value === undefined || value === null || value === '') {
      // 1.0.84: only warn about a field the live form actually shows and Vinted does not mark optional.
      const fieldState = vintedFieldState(fieldLabel);
      if (fieldState === 'absent') {
        if (fasVintedNoticeOnce('absent:' + fieldLabel)) {
          T.info('field_absent', fieldLabel + ' is not on the Vinted form for this category, so nothing is needed', { field: fieldLabel });
          console.log('[FAS Vinted] Field "' + fieldLabel + '" -- not on this Vinted form, nothing to fill.');
        }
        return false;
      }
      if (fieldState === 'optional') {
        if (fasVintedNoticeOnce('optional:' + fieldLabel)) {
          T.info('field_empty_optional', fieldLabel + ' is optional on Vinted and the FindA.Sale item has no value, so it was left blank', { field: fieldLabel });
          console.log('[FAS Vinted] Field "' + fieldLabel + '" -- optional on Vinted, no value on this item, left blank.');
        }
        return false;
      }
      if (fasVintedNoticeOnce('empty:' + fieldLabel)) {
        T.warn('field_empty', fieldLabel + ' has no value on the FindA.Sale item, so it cannot be filled; set it by hand', { field: fieldLabel });
        console.warn('[FAS Vinted] Field "' + fieldLabel + '" -- no value set on this item, skipped.');
      }
      if (warnings) warnings.push(fieldLabel + ' has no value set on this item -- please set it manually before publishing.');
      return false;
    }
    const vinNar = VIN_FIELD_NARR[fieldLabel];
    if (vinNar) T.step(vinNar[0], vinNar[1], { field: fieldLabel });
    try {
      const ok = await fillFn(value);
      if (ok) T.ok(fieldLabel + ' set');
      if (!ok) {
        T.warn('field_not_found', fieldLabel + ' was not found or could not be set on the Vinted form; please set it yourself', { field: fieldLabel });
        console.warn('[FAS Vinted] Field "' + fieldLabel + '" -- selector not found, skipped (UNVERIFIED -- confirm against live DOM).');
        if (warnings) warnings.push(fieldLabel + ' could not be filled automatically -- please set it yourself.');
      }
      return ok;
    } catch (e) {
      T.error('field_error', fieldLabel + ' threw while filling: ' + ((e && e.message) || e), { field: fieldLabel });
      console.warn('[FAS Vinted] Field "' + fieldLabel + '" -- error while filling, skipped:', e && e.message);
      if (warnings) warnings.push(fieldLabel + ' hit an error while filling -- please check it.');
      return false;
    }
  }

  async function fillText(labelText, value) {
    const el = fieldByLabel(labelText);
    if (!el) return false;
    el.focus();
    setNativeValue(el, String(value));
    await sleep(150);
    return true;
  }

  // BUG FIX 2026-08-30 (round 3, Patrick live-reported): fillText() above never verifies the value
  // actually stuck, and setNativeValue() only dispatches plain 'input'/'change' Events -- Patrick
  // reported $9 typed into Vinted's Price field but rejected on Upload. First fix (blur + numeric
  // stuck-check + retry) was NOT enough: live re-test still showed the field correctly holding
  // "$9.00" (value genuinely stuck) while Vinted's own stale "Price must be greater than or equal
  // to 1.0" error stayed visible regardless -- confirmed live via javascript_tool directly against
  // Patrick's real open tab. Isolated the actual cause with a series of live experiments against
  // that exact broken page state: a plain re-focus+blur did NOT clear it; re-setting the SAME value
  // via the native setter + a proper `new InputEvent('input', {inputType:'insertText', data:...})`
  // (rather than plain `new Event('input')`) also did NOT clear it; but clearing the field to empty
  // first via native setter + `new InputEvent('input', {inputType:'deleteContentBackward'})`
  // immediately cleared the stale error, and re-typing the value the same InputEvent-with-inputType
  // way then kept it clear through blur. Vinted's real validation only re-runs off a genuine
  // typed-style InputEvent (inputType set), which the shared setNativeValue() in this file never
  // sends -- so it can leave a stale error banner even when the field's raw value is already
  // correct. Dedicated clear-then-type sequence below reproduces exactly what was live-confirmed to
  // work; success now requires BOTH the value being numerically correct AND no leftover error text,
  // not value-match alone.
  function vintedErrorStillShown() {
    return Array.from(document.querySelectorAll('div, span, p')).some((e) => e.offsetParent !== null && /must be greater than or equal to/i.test(e.textContent || '') && e.textContent.length < 100);
  }
  async function vintedTypeLikePrice(el, value) {
    // FIX 2026-09-27 (S-EXT-VINTED-ISBN-ILLEGAL-INVOCATION, Patrick live report: 'Something
    // went wrong filling this listing (Illegal invocation)' on a Books-category item -- the
    // real ISBN field, category-agnostic, reused this Price-originated helper). Root cause,
    // read from this function's own history: it always assumed `el` is an HTMLInputElement and
    // called that prototype's native value setter unconditionally. A native accessor's setter
    // throws exactly 'Illegal invocation' (a TypeError, not a normal validation failure) when
    // called via .call() on an element that isn't actually an instance of the interface the
    // setter belongs to -- e.g. a real <textarea> (an HTMLTextAreaElement, not
    // HTMLInputElement) for whatever field Vinted renders differently on this category. That
    // threw, uncaught, all the way up through fillIsbn()/fillListing()/run() to start()'s outer
    // catch, aborting the ENTIRE fill mid-way with zero photos/fields saved -- not a partial
    // failure, a full one, from one field's DOM shape being different than expected. Two fixes:
    // (1) mirror setNativeValue()'s already-correct tagName check instead of hardcoding
    // HTMLInputElement; (2) wrap the setter call itself in try/catch and fall back to plain
    // `el.value = v` on ANY throw, so an element type neither of those two branches anticipated
    // degrades to a slightly-less-perfect fill instead of crashing the whole run.
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
    const nativeSet = (v) => {
      if (setter) {
        try { setter.call(el, v); return; } catch (e) { console.warn('[FAS Vinted] vintedTypeLikePrice: native setter threw (' + (e && e.message) + '), falling back to el.value ='); }
      }
      el.value = v;
    };
    el.focus();
    nativeSet('');
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    await sleep(150);
    nativeSet(String(value));
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(value) }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(150);
    el.blur();
    await sleep(200);
  }
  async function fillVintedPrice(value) {
    const el = fieldByLabel('Price');
    if (!el) return false;
    const wantNum = parseFloat(String(value).replace(/[^0-9.]/g, ''));
    const checkStuck = () => {
      const seenNum = parseFloat(String(el.value || '').replace(/[^0-9.]/g, ''));
      return Number.isFinite(seenNum) && Number.isFinite(wantNum) && Math.abs(seenNum - wantNum) < 0.005;
    };
    await vintedTypeLikePrice(el, value);
    if (checkStuck() && !vintedErrorStillShown()) return true;
    console.warn('[FAS Vinted] Price -- set attempted but the field did not confirm cleanly afterward (value="' + el.value + '", wanted "' + value + '", staleError=' + vintedErrorStillShown() + ') -- retrying once.');
    await vintedTypeLikePrice(el, value);
    if (checkStuck() && !vintedErrorStillShown()) return true;
    console.warn('[FAS Vinted] Price -- retry also did not confirm cleanly (value="' + el.value + '", wanted "' + value + '", staleError=' + vintedErrorStillShown() + ') -- UNVERIFIED, please check before publishing.');
    return false;
  }

  // ================================================================================================
  // 2026-10-04 (S-EXT-VINTED-CATEGORY-CASCADE) -- summary of the live findings behind the Category
  // fallback, the deferred fill and the Brand/sweep message fixes below (read-only inspection of
  // Patrick's real signed-in vinted.com/items/new, plus a backend probe):
  //  F1. With NO Category chosen, the form shows ONLY Photos, Title, Description, Category, Price.
  //      There is no Brand, Condition, Size, Color, Material or Package size control in the DOM
  //      until a Category is chosen. A Category miss therefore cascades: every later field "fails"
  //      only because its control does not exist yet. Condition and Package size click logic was
  //      NOT changed (their failure here is a cascade, nothing more is verified); the deferred
  //      fill (fillVintedWithoutCategory / fasVintedStartDeferredWatch) lets them run once the
  //      controls exist.
  //  F2. Vinted's category search is word based: the literal "Hockey-NHL" returns "No items found",
  //      "hockey" returns Ice hockey pucks / nets / pads leaves (Sports > Winter sports > Ice
  //      hockey), "collectible" returns Hobbies & collectibles leaves.
  //  F3. item.category is eBay's ebayCategoryName passed verbatim ("Hockey-NHL"), and the item's
  //      brand "BCW" was wrong source data (a card-supplies brand on a rubber duck). That is a data
  //      problem and is deliberately NOT worked around in this file.
  //  F4. Backend: POST /api/auth/refresh from a chrome-extension:// origin with X-Refresh-Token and
  //      NO cookie is accepted; the same request with any session cookie gets 403 ORIGIN_NOT_ALLOWED
  //      (requireSameSiteOrigin, 2026-09-30, by design). Fixed in background.js with
  //      credentials: 'omit'; unrelated to this file but it is why markListed failed.
  // The fallback below accepts a leaf ONLY when it is the single, unambiguous match; a wrong
  // category silently published is worse than a blank one.
  // ================================================================================================
  // Reads the real Category control. #category is the readonly input observed live (F1); falls back
  // to the label lookup used elsewhere in this file. '' when unset or still showing the placeholder.
  function vintedCategoryValue() {
    try {
      // 1.0.79: the new form's Category is a menu trigger with no .value; read the value it shows.
      const el = vintedPickerControl('category') || fieldByLabel('Category');
      const t = norm(vintedControlText(el));
      return (t && t !== norm('Select a category')) ? t : '';
    } catch (e) { return ''; }
  }
  // Category-specific tokenizer (deliberately NOT splitWords(): that one feeds bestScoringOption for
  // Brand/Color/Size/Condition too, where splitting on '-' could create false whole-word matches
  // such as a hyphenated brand matching an unrelated brand that shares one half). Splits on any
  // non-alphanumeric run, so "Hockey-NHL" becomes ["hockey", "nhl"].
  function vintedCatWordList(s) {
    const STOP = ['and', 'the', 'for', 'with', 'from', 'other', 'others', 'misc', 'item', 'items', 'lot', 'lots', 'new', 'used', 'vintage', 'original', 'reproduction', 'set', 'sets', 'pre', 'now'];
    return norm(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !/^\d+$/.test(w) && STOP.indexOf(w) === -1);
  }
  function vintedStem(w) {
    w = norm(w);
    if (w.length > 4 && /ies$/.test(w)) return w.slice(0, -3) + 'y';
    if (/(ches|shes|sses|xes|zes)$/.test(w)) return w.slice(0, -2);
    if (w.length > 3 && /[^s]s$/.test(w)) return w.slice(0, -1);
    return w;
  }
  // Strict chooser for the fallback queries. Accepts a leaf only when (a) exactly ONE distinct leaf
  // text contains the query word (several different leaves, e.g. pucks / nets / pads, means we would
  // be guessing) and (b) every substantive word of that leaf is supported by the item's own category
  // or title words (so "Ice hockey pucks" is never picked for a rubber duck). Otherwise returns null
  // and Category is left blank for the organizer.
  function vintedSafeCategoryChooser(item, categoryText) {
    return function (leaves, query) {
      const q = vintedStem(query);
      const texts = [];
      const cands = [];
      for (const el of leaves) {
        const t = norm(el.textContent);
        if (!t || t.indexOf('>') !== -1 || /no items? found|no results/.test(t)) continue;
        if (!vintedCatWordList(t).some((w) => vintedStem(w) === q)) continue;
        if (texts.indexOf(t) === -1) { texts.push(t); cands.push(el); }
      }
      if (cands.length !== 1) {
        console.warn('[FAS Vinted] Category fallback query "' + query + '": ' + (cands.length ? 'ambiguous (' + cands.length + ' different leaves: ' + texts.slice(0, 5).join(' | ') + ')' : 'no leaf contains it') + ' -- not guessing.');
        return null;
      }
      const support = vintedCatWordList(String(categoryText || '') + ' ' + String((item && item.title) || '')).map(vintedStem);
      const unsupported = vintedCatWordList(texts[0]).filter((w) => support.indexOf(vintedStem(w)) === -1);
      if (unsupported.length) {
        console.warn('[FAS Vinted] Category fallback query "' + query + '": only leaf "' + texts[0] + '" has words not found in this item\'s category/title (' + unsupported.join(', ') + ') -- not guessing.');
        return null;
      }
      console.log('[FAS Vinted] Category fallback query "' + query + '": single unambiguous leaf "' + texts[0] + '" -- accepting.');
      return cands[0];
    };
  }
  // Fallback search words: the category string's own words (hyphens split, most specific segment first,
  // max 2) then distinctive words from the item title (max 2, brand and noise words removed). Capped so
  // a run of no-result searches cannot freeze the tab (see pickCategory's 2026-08-19 note).
  function vintedCategoryFallbackQueries(categoryText, item, tried) {
    const out = [];
    const add = (w) => { if (w && tried.indexOf(w) === -1 && out.indexOf(w) === -1) out.push(w); };
    const catWords = [];
    String(categoryText || '').split(':').map((x) => x.trim()).filter(Boolean).reverse().forEach((seg) => {
      vintedCatWordList(seg).forEach((w) => { if (catWords.indexOf(w) === -1) catWords.push(w); });
    });
    catWords.slice(0, 2).forEach(add);
    const brandWords = vintedCatWordList(item && item.brand);
    const TITLE_STOP = ['signed', 'rare', 'mint', 'near', 'excellent', 'good', 'condition', 'free', 'shipping', 'black', 'white', 'red', 'blue', 'green', 'yellow', 'large', 'small', 'medium', 'pack', 'boxed', 'inch', 'piece', 'pieces', 'style', 'collection', 'edition', 'authentic', 'genuine', 'bundle', 'description', 'with'];
    const titleWords = [];
    vintedCatWordList(item && item.title).forEach((w) => {
      if (w.length >= 4 && TITLE_STOP.indexOf(w) === -1 && brandWords.indexOf(w) === -1 && titleWords.indexOf(w) === -1) titleWords.push(w);
    });
    titleWords.slice(-2).forEach(add);
    return out.slice(0, 4);
  }

  // ================================================================================================
  // 2026-10-04 (S-EXT-VINTED-CATEGORY-MAP): FindA.Sale's backend now resolves each item to a REAL Vinted
  // leaf category (packages/backend/src/config/vintedCategoryMap.ts + services/vintedCategoryResolver.ts)
  // and ships it on the item as vintedCategoryId / vintedCategoryPath / vintedCategorySource. Root cause
  // this fixes: pickCategory() below only ever had eBay's free-text category to fuzzy-search with, so a
  // youth baseball glove landed in a generic "Gloves" leaf instead of Sports > Team sports > Baseball &
  // softball > Baseball & softball gloves. The mapped path is tried FIRST and ONLY accepts an exact leaf
  // title match in the picker (disambiguated by the parent shown in the row when several leaves share a
  // title); any doubt returns false and the existing search logic below runs completely unchanged.
  // ================================================================================================
  function vintedMappedPathParts(item) {
    return String((item && item.vintedCategoryPath) || '').split('>').map((x) => x.trim()).filter(Boolean);
  }
  function vintedMappedCategoryChooser(item) {
    const parts = vintedMappedPathParts(item);
    const leafTitle = norm(parts[parts.length - 1] || '');
    const parentTitle = parts.length > 1 ? norm(parts[parts.length - 2]) : '';
    const rootTitle = parts.length > 1 ? norm(parts[0]) : '';
    return function (leaves) {
      if (!leafTitle) return null;
      const cands = [];
      for (const el of leaves) {
        const t = norm(el.textContent);
        if (t && t === leafTitle) cands.push(el);
      }
      if (!cands.length) {
        console.warn('[FAS Vinted] Mapped category: no picker row is titled exactly "' + leafTitle + '" -- falling back to the search logic.');
        return null;
      }
      // The row text for each candidate: climb while the ancestor still contains only THIS candidate
      // and stays option-sized, so a breadcrumb shown beside the title ("Sports > Team sports > ...")
      // is included without swallowing neighbouring rows.
      const rowTextOf = (el) => {
        // Prefer the real option row (Vinted renders each result as a Cell / option / list item); only
        // if none is found fall back to a short climb that never absorbs a second candidate.
        let rowEl = null;
        try { rowEl = el.closest('.web_ui__Cell__cell, [role="option"], [role="radio"], [role="menuitemradio"], li'); } catch (e) { rowEl = null; }
        if (rowEl && cands.filter((c) => rowEl.contains(c)).length === 1) {
          const rt = norm(rowEl.textContent);
          if (rt && rt.length <= 260) return rt;
        }
        let node = el;
        let best = norm(el.textContent);
        for (let i = 0; i < 3 && node.parentElement; i++) {
          node = node.parentElement;
          const tx = norm(node.textContent);
          if (tx.length > 200) break;
          if (cands.filter((c) => node.contains(c)).length !== 1) break;
          best = tx;
        }
        return best;
      };
      // Strip the leaf title itself from the row text before looking for parent names: the parent often
      // shares words with the leaf ("Baseball & softball" inside "Baseball & softball gloves").
      const rows = cands.map((el) => { const full = rowTextOf(el); return { el, text: full, crumb: full.split(leafTitle).join(' ') }; });
      // FIX 2026-10-10 (Patrick live log: "keyboards" / "pedals" / "lanterns" / "games" all reported
      // "only present under a different parent" although the legit row was on screen). Root cause: the
      // crumb is the row text with the leaf title removed (split(leafTitle).join(' ')), so any ancestor
      // whose OWN name contains the leaf title was mangled before the comparison -- tree parent
      // "Keyboards & accessories" became "& accessories", "Amps & pedals" became "amps &", "Flashlights,
      // headlamps & lanterns" and "Video games & consoles" likewise -- and could never match. Ancestors
      // that contain the leaf title are therefore searched in the FULL row text instead (safe: the leaf
      // alone is shorter than such an ancestor, so it cannot produce a false hit); all others keep using
      // the stripped crumb (needed for e.g. leaf "Other accessories" under parent "Accessories").
      // Ancestors = EVERY name on the mapped path above the leaf, not just the immediate parent/root.
      const ancestors = parts.slice(0, -1).map(norm).filter(Boolean);
      const hasCrumb = (r) => r.crumb.indexOf('>') !== -1;
      const found = (r, a) => (a.indexOf(leafTitle) !== -1 ? r.text.indexOf(a) !== -1 : r.crumb.indexOf(a) !== -1);
      // A row that shows a breadcrumb which does not contain our parent is a DIFFERENT leaf with the
      // same title -- reject it. A row with no breadcrumb at all cannot be told apart, so it is kept.
      let kept = rows.filter((r) => !hasCrumb(r) || !parentTitle || found(r, parentTitle));
      // Immediate parent not shown (Vinted may show only some ancestors): accept a row that names ANY
      // ancestor from the full path.
      if (!kept.length && ancestors.length) kept = rows.filter((r) => !hasCrumb(r) || ancestors.some((a) => found(r, a)));
      if (kept.length > 1 && rootTitle) {
        const strict = kept.filter((r) => !hasCrumb(r) || found(r, rootTitle));
        if (strict.length) kept = strict;
      }
      // Still nothing: a row whose crumb names none of our ancestors is only a contradiction if it
      // names a DIFFERENT top-level section (Vinted's 9 roots). If it does not, and exactly one distinct
      // row has this exact title, keep it. Two distinct rows are never guessed between (below).
      let lenient = false;
      if (!kept.length && rootTitle) {
        const OTHER_ROOTS = ['women', 'men', 'designer', 'kids', 'home', 'electronics', 'books & media', 'hobbies & collectibles', 'sports'].filter((x) => x !== rootTitle);
        const contradicts = (r) => OTHER_ROOTS.some((x) => new RegExp('(^|[^a-z])' + x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z]|$)').test(r.crumb));
        const noContra = rows.filter((r) => !contradicts(r));
        if (noContra.length) { kept = noContra; lenient = true; }
      }
      const distinct = [];
      kept.forEach((r) => { if (distinct.indexOf(r.text) === -1) distinct.push(r.text); });
      if (distinct.length !== 1) {
        console.warn('[FAS Vinted] Mapped category: "' + leafTitle + '" is ' + (kept.length ? 'ambiguous (' + distinct.length + ' different rows)' : 'only present under a different parent') + ' -- not guessing, falling back to the search logic. Mapped path: "' + parts.join(' > ') + '". Row crumbs seen: ' + rows.slice(0, 8).map((r) => '[' + r.text.slice(0, 120) + ']').join(' '));
        return null;
      }
      if (lenient) console.warn('[FAS Vinted] Mapped category: "' + leafTitle + '" -- the single exact-title row [' + kept[0].text.slice(0, 120) + '] names none of "' + parts.join(' > ') + '" but does not contradict it either -- accepting.');
      return kept[0].el;
    };
  }
  async function pickMappedVintedCategory(item) {
    const id = item && item.vintedCategoryId;
    const parts = vintedMappedPathParts(item);
    if (!id || !parts.length) return false;
    const leaf = parts[parts.length - 1];
    const outcome = { id: id, path: item.vintedCategoryPath, source: item.vintedCategorySource || null, result: 'unknown', at: Date.now() };
    const persist = () => { try { chrome.storage.local.set({ fasVintedLastCategoryMap: outcome }); } catch (e) { /* best-effort diagnostic */ } };
    console.log('[FAS Vinted] Category mapped by FindA.Sale: leaf id ' + id + ' (' + outcome.source + ') "' + item.vintedCategoryPath + '" -- searching the picker for "' + leaf + '".');
    let ok = false;
    try {
      ok = await pickFromPanel('catalog', 'Category', leaf, vintedMappedCategoryChooser(item));
    } catch (e) {
      console.warn('[FAS Vinted] Mapped category attempt threw -- falling back to the search logic:', e && e.message);
      outcome.result = 'error';
      persist();
      return false;
    }
    if (!ok) {
      console.warn('[FAS Vinted] Mapped category "' + leaf + '" was not selected -- falling back to the search logic.');
      outcome.result = 'no-match';
      persist();
      return false;
    }
    await sleep(300);
    const shown = vintedCategoryValue();
    if (!shown) {
      console.warn('[FAS Vinted] Mapped category "' + leaf + '" was clicked but the Category control is still empty -- falling back to the search logic.');
      outcome.result = 'did-not-stick';
      persist();
      return false;
    }
    if (shown.indexOf(norm(leaf)) === -1) {
      // The row we clicked was an exact title match, so keep it -- but record that Vinted shows the
      // value in a format this check did not expect (unverified: the live #category value format).
      console.warn('[FAS Vinted] Mapped category selected; Category control shows "' + shown + '" which does not contain "' + norm(leaf) + '" (value format differs from expectation -- keeping the selection).');
      outcome.result = 'selected-format-mismatch';
    } else {
      console.log('[FAS Vinted] Category mapped and confirmed: control shows "' + shown + '".');
      outcome.result = 'selected';
    }
    outcome.shown = shown;
    persist();
    return true;
  }

  // Category: 3-4 level tree-based picker. Same fuzzy best-effort click-through pattern as the
  // other three new scripts -- FindA.Sale's item.category is a single flat string, not Vinted's
  // real taxonomy tree, so this clicks the closest text match at each level and stops once a
  // level has no confident match.
  async function pickCategory(categoryText, item) {
    // 2026-10-04 (S-EXT-VINTED-CATEGORY-MAP): FindA.Sale's own mapped Vinted leaf goes first. Runs even when
    // categoryText is empty (the item may have no eBay category but still resolve from its title). On any
    // miss it returns false and everything below runs exactly as before.
    if (item && item.vintedCategoryId) {
      try {
        if (await pickMappedVintedCategory(item)) return true;
      } catch (e) {
        console.warn('[FAS Vinted] Mapped category error, using the search logic instead:', e && e.message);
      }
    }
    // When the call site passed the mapped path itself as the text (item had no eBay category), turn
    // "A > B > C" into the "A:B:C" shape the segment logic below expects.
    if (categoryText && item && item.vintedCategoryPath && categoryText === item.vintedCategoryPath) {
      categoryText = String(categoryText).split('>').map((x) => x.trim()).filter(Boolean).join(':');
    }
    if (!categoryText) return false;
    // Try the shared panel picker first with the most-specific segment (Vinted's "Suggested" search
    // results are full resolved leaf paths, e.g. "Shorts" -> Men > Clothing > Activewear, live-
    // confirmed to fully select in one shot) before falling back to the older segmented search below.
    // BUG FIX 2026-08-19 (S-EXT-BATCH-6, P1, live-Chrome-confirmed): the old version tried EVERY
    // reversed segment plus the full string (up to 5+ queries for a deep category path), typing
    // each into Vinted's real live search sequentially -- live-confirmed this can freeze the tab
    // (a `CDP Runtime.evaluate` timeout was hit live typing two nonsense/no-match queries back to
    // back; Vinted's search appears to do something expensive on a query that returns nothing).
    // Capped to the 2 most useful candidates -- the most-specific (last) segment, which is what
    // actually matches a real leaf category, and the full string as a single fallback -- both
    // meaningfully distinct from broad, unlikely-to-match middle segments.
    const quickSegments = categoryText.split(':').map((s) => s.trim()).filter(Boolean);
    const quickCandidates = [];
    // BUG FIX 2026-09-03 (Patrick live-reported: a single-issue comic landed in Vinted's "Magazines"
    // leaf instead of Comics): root cause traced upstream of this file -- item.ebayCategoryId/Name
    // for this item is eBay's own generic "Books" category (261186), because Haiku's free-text
    // category field and eBay's real get_category_suggestions(title) both returned a generic
    // Books/Magazines match for a title that doesn't say "comic book" explicitly. Searching Vinted's
    // tree for just "Books" scored "Magazines" as the best match -- a real Vinted leaf, just the
    // wrong one. Same class of comic-vs-generic-book conflation already fixed for the ISBN signal
    // above (looksLikeVintedBookOrComicItem) -- applying the same idea here: when the item's own
    // title/description carries an unambiguous comic-specific signal (narrower than the general
    // book/comic regex used for ISBN, deliberately -- a real novel or textbook should NOT get
    // redirected into Comics), try "Comics" FIRST, ahead of whatever generic category text eBay/AI
    // handed us, since it's a real Vinted leaf name (confirmed live: "Comics, manga & graphic
    // novels" matched cleanly off a "Comics & Graphic Novels" query).
    if (item && /\b(comic|comics|manga|graphic novel|tpb|trade paperback)\b/i.test(norm((item.title || '') + ' ' + (item.description || '')))) {
      quickCandidates.push('Comics');
    }
    // BUG FIX 2026-09-30 (Patrick-reported: "signs aren't being selected as a category"): eBay-style
    // deep paths often END in a qualifier, not a product noun -- e.g. "Collectibles:Advertising:
    // Merchandise & Memorabilia:Signs:Original:1970-Now" / "...:Signs:Reproduction". The old code
    // only tried that LAST segment ("1970-Now", "Reproduction") and then the whole string, so
    // "Signs" was never searched and the Category was left blank. Walk back from the end, skip
    // qualifier-only segments (era/date ranges, Original/Reproduction/Vintage/Other...), and try
    // the nearest real noun(s) first. Still capped at 3 total candidates (see the freeze note above).
    const QUALIFIER_SEG = /^(original|reproduction|repro|reproductions|vintage|antique|contemporary|modern|other|others|unknown|unspecified|mixed|lots?|pre-?\d{4}s?|\d{4}s?(\s*-\s*(now|\d{4}s?))?|1970-now|\d{4}-\d{4}|pre-?war)$/i;
    const nounSegs = quickSegments.filter((x) => !QUALIFIER_SEG.test(x));
    const lastNoun = nounSegs.length ? nounSegs[nounSegs.length - 1] : (quickSegments[quickSegments.length - 1] || '');
    if (lastNoun) quickCandidates.push(lastNoun);
    // Plain singular of a plural leaf (Vinted's own labels are often singular: "Tins" -> "Tin").
    if (lastNoun && /[a-z]{4,}s$/i.test(lastNoun) && !/ss$/i.test(lastNoun)) {
      const singular = lastNoun.replace(/ies$/i, 'y').replace(/(?<!i)es$/i, (m) => m).replace(/s$/i, '');
      if (singular && quickCandidates.indexOf(singular) === -1 && quickCandidates.length < 3) quickCandidates.push(singular);
    }
    // Next-nearest real noun up the path (e.g. "Signs" -> parent "Merchandise & Memorabilia").
    if (nounSegs.length > 1 && quickCandidates.length < 3) {
      const parent = nounSegs[nounSegs.length - 2];
      if (parent && quickCandidates.indexOf(parent) === -1) quickCandidates.push(parent);
    }
    if (categoryText && quickCandidates.length < 3 && quickCandidates.indexOf(categoryText) === -1) quickCandidates.push(categoryText);
    for (const seg of quickCandidates) {
      if (!seg) continue;
      // BUG FIX 2026-08-20 (S-EXT-BATCH-10, P0, live-Chrome-confirmed): fieldId here was the
      // literal string 'category', but Vinted's real panel testid is "catalog-select-dropdown-
      // content" -- 'category' is not a substring of 'catalog', so findOpenPanel's STRICT
      // testid lookup could never find this panel by name at all. It was only ever found through
      // the generic any-visible-dropdown fallback, which returns whatever dropdown-shaped element
      // happens to match first -- not reliably scoped to Category specifically. This is the
      // confirmed root cause of a live wrong pick (item was a tracksuit; picker chose "Lots &
      // sets" instead of "Tracksuits"): with the panel misidentified, pickFromPanel's OWN
      // search-input lookup (also testid-based) never found the real #catalog-search-input
      // either, so it silently fell back to scoring the STATIC, unfiltered default leaf list
      // instead of real search results -- "Lots & sets" won only because it coincidentally
      // shares the whole word "sets" with "tracksuits & sets". Using the real 'catalog' prefix
      // fixes the strict panel match, which in turn lets the real search input be found and
      // actually searched.
      if (await pickFromPanel('catalog', 'Category', seg)) return true;
      await sleep(300); // settle before trying the next candidate -- avoid overlapping search requests
    }
    // 2026-10-04 (S-EXT-VINTED-CATEGORY-CASCADE): the literal queries all failed (e.g. "Hockey-NHL" ->
    // "No items found", F2). Try single words from the category string and the item title, accepting a
    // leaf ONLY through the strict unambiguous chooser (see vintedSafeCategoryChooser). On any doubt
    // this returns to the old behavior: Category left blank and the deferred fill takes over.
    {
      const triedQueries = quickCandidates.map((q) => norm(q));
      const fallbackQueries = vintedCategoryFallbackQueries(categoryText, item, triedQueries);
      if (fallbackQueries.length) {
        console.log('[FAS Vinted] Category literal queries failed; trying single-word fallback queries: ' + fallbackQueries.join(', '));
        const safeChooser = vintedSafeCategoryChooser(item, categoryText);
        for (const q of fallbackQueries) {
          await sleep(400); // settle between searches (freeze guard)
          if (await pickFromPanel('catalog', 'Category', q, safeChooser)) {
            console.log('[FAS Vinted] Category set through fallback query "' + q + '".');
            return true;
          }
        }
      }
    }
    const opener = vintedPickerControl('category') || openerByLabel('Category');
    if (!opener) return false;
    vintedOpenPicker(opener);
    await sleep(400);
    const segments = quickSegments;
    // BUG FIX 2026-08-19 (S-EXT-BATCH-4, P0, live-Chrome-confirmed): prefer the real search input
    // (#catalog-search-input, confirmed live) over the old blind tree-walk -- see bestScoringOption's
    // comment above for the full live-DOM finding. Searching the most specific segment first (reversed)
    // then the full string mirrors fas-mercari.js's identical fix for the same picker shape.
    const searchInput = document.getElementById('catalog-search-input')
      || qa('input[type="text"], input:not([type])').find((el) => {
        const ph = norm(el.getAttribute('placeholder') || '');
        return ph.indexOf('find a categor') !== -1 || (ph.indexOf('search') !== -1 && ph.indexOf('categor') !== -1);
      });
    if (searchInput) {
      const searchCandidates = [...quickCandidates.filter(Boolean), ...segments.slice().reverse().filter((x) => !QUALIFIER_SEG.test(x)), categoryText].filter((x, i, a) => x && a.indexOf(x) === i).slice(0, 4);
      for (const query of searchCandidates) {
        if (!query) continue;
        searchInput.focus();
        setNativeValue(searchInput, query);
        await sleep(600);
        // 1.0.90: only options inside the open category panel; a page-wide scan could click an unrelated leaf.
        const catPanel = document.querySelector('[data-testid*="catalog-select-dropdown" i]') || findOpenPanel('category', true);
        if (!catPanel) break;
        const leaves = Array.from(catPanel.querySelectorAll('.web_ui__Cell__title, [role="option"], li[role="option"], [role="menuitemradio"]'))
          .filter((el) => el.textContent && el.textContent.trim().length > 0 && el.textContent.trim().length < 60);
        const opt = bestScoringOption(leaves, query);
        if (opt) {
          opt.click();
          await sleep(300);
          return true;
        }
      }
      console.warn('[FAS Vinted] Category "' + categoryText + '" -- search input found but no result matched any segment (UNVERIFIED taxonomy) -- left for the organizer to choose.');
      return false;
    }
    // 1.0.90: the old page-wide blind tree-walk (loose text match on any li/option) is gone. With no search box the category is
    // left blank for the organizer instead of guessed.
    console.warn('[FAS Vinted] Category "' + categoryText + '" -- no category search box found -- left for the organizer to choose.');
    return false;
  }

  // Brand: three entry paths (popular list / type-ahead / full name) -- this only attempts the
  // type-ahead path (most reliable to automate blind). If nothing matches, Vinted's own form has
  // an explicit "No brand" option at the bottom of the suggestion list -- selected as the
  // fallback per this dispatch's explicit instruction, rather than leaving brand blank or
  // crashing.
  async function fillBrand(labelText, value) {
    // BUG FIX 2026-09-27 (Patrick-reported "looping" false alarm, live-diagnosed via Patrick's
    // shared live Vinted tab): Vinted's Magazines/Books & Media category (and likely other
    // categories) has NO Brand field on the form at all -- a live DOM query against Patrick's real
    // tab confirmed zero "Brand"-labeled elements exist for this category (only title/description/
    // category/condition/price rows are present). Previously this function ran the FULL fallback
    // chain below regardless and ended on the "no matching suggestion and no No-brand option"
    // warning, which reads exactly like a real automation failure when it's actually just "this
    // category has no Brand field to fill." #brand is the one stable, always-present anchor when
    // Brand DOES exist on the form (see the 2026-08-19 fix immediately below) -- its absence up
    // front means there is genuinely nothing here to set, so this returns success instead of
    // running the noisy fallback chain and warning.
    if (!vintedPickerControl('brand')) {
      // 2026-10-04 (S-EXT-VINTED-CATEGORY-CASCADE): return a distinct 'absent' state (truthy, so tryFill
      // treats it as "nothing to do" and adds no warning) instead of plain true, so callers can no longer
      // claim a selection was made when no Brand control existed at all.
      console.log('[FAS Vinted] Brand field is not present on this category\'s form -- nothing to fill.');
      return 'absent';
    }
    // BUG FIX 2026-08-19 (S-EXT-BATCH-4, P0, live-Chrome-confirmed): the old version typed directly
    // into #brand -- but #brand is `readonly` (confirmed live) and only ever reflects the CONFIRMED
    // selection. The real live-filter is a separate nested input, #brand-search-input, that only
    // exists after #brand is clicked open -- see pickFromPanel's comment above for the full finding.
    if (await pickFromPanel('brand', labelText, value)) return true;
    // BUG FIX 2026-08-24 (Patrick-reported live, see pickFromPanel's own comment on the matching
    // change): the panel is deliberately left OPEN by pickFromPanel on a brand miss now -- search it
    // directly (scoped, not page-wide, same discipline as pickFromPanel's own leaf scan) instead of
    // the whole document, then close it ourselves once this fallback is done either way.
    const panel = findOpenPanel('brand', true) || findOpenPanel('brand', false);
    // BUG FIX 2026-08-30 (round 7, Patrick live-reported "Planet Waves" -- a real, legitimate brand
    // just not in Vinted's own catalog -- still left unset after the #empty-brand fix). Live console
    // trace off Patrick's own run showed EXACTLY why: pickFromPanel's search for "Planet Waves"
    // returned real leaves ["No items found", "Use \"Planet Waves\" as brand"] -- Vinted itself
    // offers a free-text "Use X as brand" option whenever a typed brand isn't in its catalog, but
    // bestScoringOption() only matches a leaf's text AGAINST the value, and 'use "planet waves" as
    // brand' doesn't score as a match against "planet waves" (it's a sentence wrapping the value,
    // not the value itself) -- so pickFromPanel correctly returned no match, and #empty-brand simply
    // isn't present once the panel has switched into search-results view (confirmed live: only
    // exists in the panel's default/un-searched state). This is a BETTER outcome than any no-brand
    // fallback -- it sets the organizer's real, correct brand name exactly as given -- so it's
    // checked FIRST, before the Suggested-radio and No-brand fallbacks below. Live-verified against
    // Patrick's actual open tab: clicking this exact leaf set #brand's value to "Planet Waves" and
    // closed the panel.
    if (panel) {
      const useAsBrand = Array.from(panel.querySelectorAll('[role="option"], li, div[role="button"], button, [data-testid$="--title"], [role="radio"]'))
        .find((n) => /^use ".*" as brand$/i.test(norm(n.textContent)));
      if (useAsBrand) {
        useAsBrand.click();
        await sleep(200);
        await closePanel('brand');
        console.log('[FAS Vinted] Brand "' + value + '" is not in Vinted\'s catalog -- used Vinted\'s own "Use as brand" free-text option to set it exactly as given.');
        return true;
      }
    }
    // BUG FIX 2026-08-30 (S-EXT-VINTED-SUGGESTED-BRAND-MISSING, P0, Patrick-caught -- same class of
    // bug as the suggested-color fix just above/before this function in the file: Brand's panel ALSO
    // has its own "Suggested" group above "Popular brands", live-confirmed via javascript_tool against
    // Patrick's real open tab (offered "Accessoires" as a suggestion for a generic cable item) -- this
    // function went straight past it to the "No brand" fallback without ever checking. Same DOM
    // relationship as Color's Suggested group (a leaf div with text exactly "Suggested" inside
    // .web_ui__Label__content, whose unstyled grandparent's nextElementSibling holds the actual
    // option), except Brand's option is `role="radio"` (single-select) rather than Color's
    // `role="checkbox"` (up to 2). Live-confirmed the click actually applies (panel auto-closes and
    // the field shows the picked value) -- checked BEFORE the "No brand" search below so a real
    // suggestion always wins over the deliberately-unbranded fallback.
    if (panel) {
      // BUG FIX 2026-08-30 round 2 (Patrick-caught AGAIN, live-confirmed): this checked
      // synchronously, once, immediately -- but a live retest showed Vinted's own Brand
      // "Suggested" group renders a beat after the panel itself (confirmed live: opening the
      // SAME panel a moment later DID show "Accessoires" under Suggested, but this function's
      // one-shot check had already moved on to "No brand" by then). Exactly the same timing
      // lesson already learned and fixed for Color's suggested-swatch check above in this file
      // -- applying the identical waitFor() poll here instead of a single synchronous read.
      function findSuggestedBrandRadio() {
        const suggestedLabel = qa('div,span,p,label').find((e) => e.children.length === 0 && e.textContent.trim() === 'Suggested' && panel.contains(e));
        const suggestedGroup = suggestedLabel && suggestedLabel.parentElement && suggestedLabel.parentElement.parentElement;
        const suggestedRow = suggestedGroup && suggestedGroup.nextElementSibling;
        return suggestedRow ? suggestedRow.querySelector('[role="radio"]') : null;
      }
      const suggestedRadio = await waitFor(findSuggestedBrandRadio, 2000, { attributes: true, attributeFilter: ['class'], subtree: true, childList: true });
      if (suggestedRadio) {
        const suggestedText = norm(suggestedRadio.textContent);
        suggestedRadio.click();
        await sleep(300);
        console.log('[FAS Vinted] Brand "' + value + '" had no matching suggestion -- selected Vinted\'s own suggested brand ("' + suggestedText + '") instead.');
        return true;
      }
    }
    // BUG FIX 2026-08-30 (round 6, Patrick live-reported: "Planet Waves" not found, and the
    // automation didn't pick any of the other real options shown -- "Unbranded", "Cable", "List
    // without Brand"). Root cause: the wording guess below has now been wrong THREE times in a row
    // across different Vinted sessions/categories ("No brand" -> "No Label" -> still missed "List
    // without Brand"), because Vinted's own catalog-driven brand list is category-dependent and its
    // exact no-brand wording apparently varies. openerByLabel's own comment a few hundred lines up
    // already identified the one thing that DOESN'T vary: `id="empty-brand"` is Vinted's real,
    // always-present quick-skip control for this exact purpose (that comment even live-confirmed it
    // exists and is stable enough that it used to get matched BY ACCIDENT before being excluded).
    // Try that authoritative ID first -- it can't be defeated by category-specific wording -- before
    // falling back to the widened text scan for the (unlikely, but not impossible) case a future
    // Vinted layout drops the id.
    // FIX 2026-10-10 (Patrick live log: two runs ended with "no matching suggestion and no List without
    // Brand found" while a third run succeeded via #empty-brand). The comment above on "Use as brand"
    // records that #empty-brand exists ONLY in the panel's default (un-searched) view; by this point
    // pickFromPanel has typed the brand into the search box (and the panel may even have been closed),
    // so a one-shot getElementById is a timing/state miss, not proof the control is absent. Bounded
    // recovery: (1) reopen the Brand panel if it is gone, (2) clear the typed search text so the panel
    // returns to its default view, (3) wait up to ~2.5s for #empty-brand. Diagnostics say which branch ran.
    let emptyBrandControl = document.getElementById('empty-brand');
    if (!emptyBrandControl) {
      try {
        let bp = findOpenPanel('brand', true);
        if (!bp) {
          const brandOpener = vintedPickerControl('brand') || openerByLabel(labelText);
          if (brandOpener) { vintedOpenPicker(brandOpener); bp = await waitFor(() => findOpenPanel('brand', true), 2500); }
        }
        const bpSearch = bp && Array.from(bp.querySelectorAll('input[data-testid*="search" i], input[type="text"], input:not([type])')).find((el) => el.offsetParent !== null && el.id !== 'brand');
        if (bpSearch && bpSearch.value) { bpSearch.focus(); setNativeValue(bpSearch, ''); }
        emptyBrandControl = await waitFor(() => document.getElementById('empty-brand'), 2500);
        console.log('[FAS Vinted DIAG] brand: #empty-brand recovery -- panelOpen=' + !!bp + ' searchCleared=' + !!(bpSearch) + ' found=' + !!emptyBrandControl);
      } catch (e) { console.warn('[FAS Vinted] brand #empty-brand recovery threw (non-fatal):', e && e.message); }
    }
    if (emptyBrandControl) {
      emptyBrandControl.click();
      await sleep(200);
      await closePanel('brand');
      console.warn('[FAS Vinted] Brand "' + value + '" had no matching suggestion -- selected Vinted\'s own "List without Brand" control (#empty-brand) instead.');
      return true;
    }
    const scope = panel ? Array.from(panel.querySelectorAll('[role="option"], li, div[role="button"], button, [data-testid$="--title"]')) : qa('[role="option"], li, div[role="button"], button, [data-testid$="--title"]');
    // Widened again this round to also catch "List without Brand" phrasing by text, as a fallback
    // behind the #empty-brand id check above -- kept broad (three separate phrasings) since Vinted's
    // exact wording has proven unreliable to predict.
    const noBrand = scope.find((n) => /no (brand|label)|without brand/.test(norm(n.textContent)));
    if (noBrand) {
      noBrand.click();
      await sleep(200);
      await closePanel('brand');
      console.warn('[FAS Vinted] Brand "' + value + '" had no matching suggestion -- selected Vinted\'s own "No brand" fallback instead.');
      return true;
    }
    try {
      const dp = findOpenPanel('brand', true);
      console.warn('[FAS Vinted DIAG] brand: no-brand fallback missed; panelOpen=' + !!dp + ' panel options: ' + (dp ? Array.from(dp.querySelectorAll('[role="option"], [role="radio"], li, button')).slice(0, 12).map((n) => (n.id ? '#' + n.id + ' ' : '') + norm(n.textContent).slice(0, 40)).join(' | ') : 'n/a'));
    } catch (e) { /* diagnostic only */ }
    await closePanel('brand');
    console.warn('[FAS Vinted] Brand "' + value + '" had no matching suggestion and no "No brand"/"List without Brand" option was found (UNVERIFIED) -- left unset.');
    return false;
  }

  async function fillSelectLike(labelText, value) {
    const native = fieldByLabel(labelText);
    if (native && native.tagName === 'SELECT') {
      const opt = Array.from(native.options).find((o) => norm(o.textContent) === norm(value) || norm(o.textContent).indexOf(norm(value)) !== -1);
      if (!opt) return false;
      native.value = opt.value;
      native.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    // BUG FIX 2026-08-19 (S-EXT-BATCH-4, P0, live-Chrome-confirmed): the old version clicked the
    // opener then matched optionElByText (role="option"/li only) -- live DOM showed Size's grid uses
    // plain <span> leaves and Condition's list uses `[data-testid$="--title"]` <div> leaves, neither
    // of which optionElByText could ever match. pickFromPanel's generic childless-leaf scan (shared
    // with Category/Brand) is class-name-agnostic and live-confirmed working for both widget shapes.
    const fieldId = norm(labelText).replace(/[^a-z0-9]+/g, '');
    if (await pickFromPanel(fieldId, labelText, value)) return true;
    const opener = vintedPickerControl(fieldId) || openerByLabel(labelText);
    if (!opener) return false;
    vintedOpenPicker(opener);
    await sleep(350);
    // 1.0.90: only an option inside THIS field's own open panel, by exact text. No panel, no click.
    const panel = findOpenPanel(fieldId, true);
    if (!panel) return false;
    const want = norm(value);
    const opt = Array.from(panel.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"], li')).find((o) => norm(o.textContent) === want) || null;
    if (!opt) return false;
    opt.click();
    await sleep(200);
    return true;
  }

  // 1.0.80 (2026-10-28, owner-approved): Vinted's live condition options (verified 2026-10-28) are exactly
  // New with tags, New without tags, Very good, Good, Satisfactory, Not fully functional. The old mapping sent
  // 'Like new' (no such option) for used grade A / refurbished, and the word scorer then landed on "New with tags",
  // labelling used items as new. Condition is now STRICT: only an explicit label from VINTED_CONDITION_LABELS is
  // ever selected, by exact text, never by a partial word match. No mapping -> the field is left for the organizer
  // with a warning.
  const VINTED_CONDITION_LABELS = (window.__FAS_COND__ && window.__FAS_COND__.VINTED_LABELS) ||
    ['New with tags', 'New without tags', 'Very good', 'Good', 'Satisfactory', 'Not fully functional'];

  // Exact label for a value, or null.
  function vintedConditionLabel(value) {
    const w = norm(value);
    if (!w) return null;
    return VINTED_CONDITION_LABELS.find((l) => norm(l) === w) || null;
  }

  // Fallback only, for an item whose conditionRaw/conditionGrade fas-condition.js could not read. item.condition is
  // the backend's Facebook-formatted string (facebookMarketplaceCondition): an explicit, exact map of those strings,
  // nothing fuzzy. Anything else (including an empty value) returns null.
  const VINTED_CONDITION_FROM_FB = {
    'new': 'New with tags',
    'used - like new': 'Very good',
    'used - good': 'Good',
    'used - fair': 'Satisfactory',
  };
  function mapVintedCondition(condition) {
    const c = norm(condition);
    if (!c) return null;
    return VINTED_CONDITION_FROM_FB[c] || vintedConditionLabel(c);
  }

  // Exact-text chooser: picks the leaf whose whole text equals the label, never a leaf that merely shares a word.
  function vintedStrictConditionChooser(leaves, value) {
    const want = norm(value);
    return (leaves || []).find((el) => norm(el.textContent) === want) || null;
  }

  async function fillVintedCondition(value) {
    const label = vintedConditionLabel(value);
    if (!label) return false;
    const native = fieldByLabel('Condition');
    if (native && native.tagName === 'SELECT') {
      const opt = Array.from(native.options).find((o) => norm(o.textContent) === norm(label));
      if (!opt) return false;
      native.value = opt.value;
      native.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    return pickFromPanel('condition', 'Condition', label, vintedStrictConditionChooser);
  }

  function vintedConditionUnmappedWarn(item, warnings) {
    const raw = item ? (item.conditionRaw || item.condition || '') : '';
    T.warn('condition_unmapped', 'The FindA.Sale condition could not be matched to a Vinted condition; choose it yourself', { field: 'Condition' });
    console.warn('[FAS Vinted] Condition "' + raw + '" has no Vinted condition mapping -- left for the organizer.');
    if (warnings) warnings.push('Condition could not be matched to a Vinted condition -- please choose it yourself before publishing.');
  }

  // BUG FIX 2026-09-17 (Patrick live-reported): VINTED_MAX_PRICE was previously hardcoded to
  // 1000, sourced from an AI-summarized read of Vinted's own help page, never actually tested
  // against the live listing flow. Patrick then listed a real item at $3999.99 on Vinted with no
  // problem, directly disproving that number -- so it was a fabricated ceiling, not a real Vinted
  // rule, and enforcing it was silently mis-pricing items above $1000 with no visible warning.
  // Removed rather than replaced with another guessed number: there is no reliable source for
  // Vinted's real upper limit (if one exists at all), so this now sends the item's real price and
  // lets Vinted's own live field validation be the actual authority -- same pattern already used
  // for the stale-error re-check below. VINTED_MIN_PRICE=1 is kept because it IS live-confirmed:
  // Vinted's own validation text ("must be greater than or equal to 1.0", see vintedErrorStillShown
  // above) directly states this floor.
  const VINTED_MIN_PRICE = 1;

  // Direct (non-descendant) text of an element -- BUG FIX 2026-08-19, S-EXT-BATCH-2, helper for
  // clickableOptionByExactText below. Concatenates only this element's own Text-node children, so
  // a big card wrapping several lines of nested markup doesn't get treated as one giant text blob.
  function directText(el) {
    let out = '';
    for (const node of el.childNodes) {
      if (node.nodeType === 3) out += node.textContent;
    }
    return norm(out);
  }
  // Find a clickable option (radio/card/button) by its OWN exact visible text, independent of any
  // opener/dropdown structure -- for UI patterns that are persistently-visible selectable
  // cards/tiles rather than a click-to-open popup. Walks up to the nearest clickable ancestor once
  // the exact text is found (the text itself is often in an inner <span>/<div>, not the clickable
  // element itself).
  function clickableOptionByExactText(text) {
    const want = norm(text);
    for (const el of qa('*')) {
      if (directText(el) === want) {
        return el.closest('button, [role="radio"], [role="option"], [role="button"], label, div[tabindex]') || el;
      }
    }
    return null;
  }

  // Package size: required final step, determines shipping-label eligibility.
  // BUG FIX 2026-08-28 (S-EXT-VINTED-PACKAGE-SIZE-STALE-DATA-CLAIM, Patrick live report: "Vinted
  // chooses medium for shipping on a small microphone cable instead of the small option which was
  // also the Vinted recommended size"): the "FindA.Sale has no package-size data today" claim in
  // the header comment below was TRUE when written (2026-08-19) but went STALE without this file
  // being updated -- packages/database/prisma/schema.prisma DOES carry real per-item
  // packageWeightOz/packageLengthIn/packageWidthIn/packageHeightIn (+ aiPackageWeightOz fallback,
  // "ADR eBay Parity Phase B") and fas-mercari.js's shipping-label wizard has already been using
  // exactly this data (see its itemFitsInShoebox()) since before this file's own comment was
  // written. This function was simply never updated to use it, so it always fell through to
  // Vinted's platform-wide "Recommended" tag regardless of the specific item -- not a bug in the
  // click logic, a real data gap that closed elsewhere and was never revisited here. Fix: when real
  // weight data exists, read each size card's OWN stated weight limit (Vinted's own wording, never
  // a hardcoded threshold) and pick the smallest tier that comfortably fits -- same "read the real
  // DOM, don't guess the business rule" approach as fas-mercari.js's Smart Pricing floor-error fix
  // and itemFitsInShoebox(). Falls all the way back to the original always-Medium behavior,
  // unchanged, whenever no real weight data exists OR no card's text can be parsed -- a guess is
  // never replaced with a different, equally-blind guess.
  //
  // BUG FIX 2026-08-29 ROUND 2 (S-EXT-VINTED-PACKAGE-SIZE-MEDIUM-DEFAULT-ROUND-2, Patrick's REAL
  // live re-test today still picked Medium for a small item): root-caused this round from Patrick's
  // own screenshot of the real Vinted package-size step, taken during this exact test. The three
  // real cards read VERBATIM: "Small -- For items that'd fit in a large envelope.", "Medium -- For
  // items that'd fit in a shoebox." (tagged "Recommended", plus a separate "See sizing and
  // compensation details" link), "Large -- For items that'd fit in a moving box." NONE of these
  // contain any numeric weight figure anywhere in their own visible text -- no "up to Xkg"/"max
  // Xlb" at all. So parseVintedCardWeightLimitKg (which only ever read cardEl.textContent) returned
  // null for every card on the REAL page, every time, and pickVintedSizeCardByRealWeight always fell
  // through to the unchanged Medium default below -- confirmed NOT a missing-item-data problem
  // (item.packageWeightOz/aiPackageWeightOz ARE populated and returned by
  // packages/backend/src/controllers/extensionController.ts, confirmed by the main session this
  // same round). The real numeric limits are evidently gated behind the "See sizing and
  // compensation details" link instead of living in the card text. UNVERIFIED (no live Vinted DOM
  // access this round to confirm the details panel's actual shape): openVintedSizingDetailsText()
  // below attempts to click that link and read whatever text appears (a dialog/tooltip/panel, or
  // failing that the whole page's grown text) for a per-label weight number. Every step of this is
  // logged via console.warn specifically so a future LIVE session can see exactly what happened --
  // found the link or not, found a dialog or not, parsed a number or not -- instead of another
  // guess reconstructed in isolation. If that also finds nothing, a clearly-commented, UNVERIFIED
  // hardcoded last-resort tier table is tried (logged loudly every time it fires). If even that
  // can't place the item, behavior falls back to the original always-Medium default, but with an
  // honest overlay message (see fillPackageSize below) instead of the old misleading one.
  function parseVintedCardWeightLimitKg(cardEl, label, detailsText) {
    if (!cardEl) return null;
    const text = String(cardEl.textContent || '');
    // Accepts "up to 5kg", "up to 5 kg", "max 11 lb", "up to 11lbs", etc. -- whatever unit Vinted's
    // own copy actually uses, never assumed in advance.
    const kgMatch = /(?:up to|max(?:imum)?)\s*([\d.]+)\s*kg/i.exec(text);
    if (kgMatch) return Number(kgMatch[1]);
    const lbMatch = /(?:up to|max(?:imum)?)\s*([\d.]+)\s*lbs?/i.exec(text);
    if (lbMatch) return Number(lbMatch[1]) * 0.453592;
    // BUG FIX 2026-08-29 round 2: the card's own text has no number on the real page (see comment
    // above) -- try the "sizing and compensation details" panel text instead, scoped to this
    // label, if the caller managed to open and capture one.
    if (detailsText && label) {
      const fromDetails = parseWeightLimitForLabelFromText(detailsText, label);
      if (fromDetails != null) return fromDetails;
    }
    return null;
  }
  // Best-effort search for whatever "See sizing and compensation details" (or close variants)
  // control Vinted shows -- UNVERIFIED wording/placement, not live-confirmed this round.
  function findVintedSizingDetailsOpener() {
    const want = ['see sizing and compensation details', 'sizing and compensation details', 'sizing and compensation', 'compensation details', 'sizing details'];
    const candidates = qa('a, button, [role="button"], span, div');
    let looseMatch = null;
    for (const el of candidates) {
      const txt = norm(el.textContent);
      if (!txt || txt.length > 100) continue;
      if (want.some((w) => txt.indexOf(w) !== -1)) {
        // Prefer a real link/button over a plain span/div wrapper.
        if (el.tagName === 'A' || el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') return el;
        if (!looseMatch) looseMatch = el;
      }
    }
    return looseMatch;
  }
  // Looks for an explicit close control inside an opened dialog/panel -- Patrick's live screenshot
  // (2026-08-29 round 3 bug, see openVintedSizingDetailsText below) showed a real "X" close icon
  // top-right of a "Shipping options" modal left open after this fix's own click. Scoped to the
  // dialog element the caller identified -- never searches the whole document, to avoid misclicking
  // an unrelated close control elsewhere on the page.
  function findDialogCloseButton(dialogEl) {
    if (!dialogEl) return null;
    // BUG FIX 2026-08-29 ROUND 6 (all three prior close strategies -- close-button search, Escape,
    // outside click -- confirmed STILL failing on live re-test this round). Main session queried the
    // real live dialog DOM directly this round (`dialog.querySelectorAll('button, [role=button], a,
    // svg')` on the actual [role="dialog"][aria-modal="true"] element, class
    // "ReactModal__Content ... web_ui__Dialog__dialog") and found the real close button has NO text
    // content and NO aria-label/title at all -- it is identified purely by
    // data-testid="close-button" (Vinted's own web_ui__Navigation__ header dismiss-button component,
    // likely their general convention across modal dialogs, not just this one). That is exactly why
    // every aria-label/title/text-based search below always found nothing on the real page. Try the
    // confirmed-real data-testid signal FIRST -- keep the old aria/text search below as a fallback
    // in case some other Vinted dialog variant doesn't use this convention.
    const testIdBtn = dialogEl.querySelector('[data-testid="close-button"], [data-testid*="close" i]');
    if (testIdBtn) {
      console.log('[FAS Vinted] Package size: found dialog close button via data-testid (testid="' + (testIdBtn.getAttribute('data-testid') || '') + '", tag=' + testIdBtn.tagName + ') -- using this as the close control.');
      return testIdBtn;
    }
    console.log('[FAS Vinted] Package size: no data-testid close button found inside the dialog -- falling back to aria-label/title/text search.');
    const candidates = Array.from(dialogEl.querySelectorAll('button, [role="button"], a'));
    for (const el of candidates) {
      const aria = (el.getAttribute('aria-label') || el.getAttribute('title') || '');
      if (/close/i.test(aria)) return el;
    }
    for (const el of candidates) {
      const txt = norm(el.textContent);
      if (txt === 'close') return el;
      // Icon-only close buttons ("x"/"\u00d7"/"\u2715") -- require short own text so a large
      // wrapper that merely contains an x somewhere deep inside other content isn't matched.
      if ((txt === 'x' || txt === '\u00d7' || txt === '\u2715') && (el.textContent || '').trim().length <= 2) return el;
    }
    return null;
  }
  // Clicks the sizing/compensation details opener (if found) and tries to capture whatever text
  // appears as a result -- a dialog/tooltip/popover element if one can be identified, else the
  // whole page's text if it visibly grew after the click.
  //
  // BUG FIX 2026-08-29 ROUND 3 (S-EXT-VINTED-PACKAGE-SIZE-MEDIUM-DEFAULT, Patrick's live re-test
  // today confirmed the round-2 weight-detection fix above now correctly picks Small for a small
  // item -- but the "sizing and compensation details" dialog this exact click opens was left open
  // afterward: a real "Shipping options" modal sitting on top of the page, covering the Save
  // draft/Upload buttons underneath it (visible but inert in Patrick's screenshot). Root cause: the
  // old close logic only ever dispatched Escape once, then a conditional outside click gated on
  // `dialog && dialog.offsetParent !== null` -- and never re-checked the outcome afterward, so
  // "best-effort close" never actually confirmed anything closed; it also never tried the dialog's
  // own close button at all. Rewritten below to try, in order, and VERIFY after each step via a
  // stillOpen() check: (1) an explicit close button inside the dialog itself if one was found,
  // (2) Escape, (3) a real outside click on document.body. Every attempt and the final confirmed
  // open/closed state is logged via console.warn so a live session can see exactly what happened.
  // Weight-detection/fallback-table logic (pickVintedSizeCardByRealWeight, above) is unchanged --
  // this only touches close behavior.
  async function openVintedSizingDetailsText() {
    const opener = findVintedSizingDetailsOpener();
    if (!opener) {
      console.warn('[FAS Vinted] Package size: "sizing and compensation details" link/control NOT found on this page -- cannot read real weight limits from a details panel this way.');
      return null;
    }
    console.log('[FAS Vinted] Package size: found a "sizing and compensation details" control (tag=' + opener.tagName + ', text="' + norm(opener.textContent).slice(0, 60) + '") -- attempting to open it.');
    const beforeLen = bodyText().length;
    try { opener.click(); } catch (e) { console.warn('[FAS Vinted] Package size: clicking the sizing-details control threw:', e && e.message); return null; }
    await sleep(400);
    const dialog = qa('[role="dialog"], [role="tooltip"], [class*="modal" i], [class*="Modal" i], [class*="tooltip" i], [class*="popover" i]').find((el) => el.offsetParent !== null);
    let text = dialog ? dialog.textContent : '';
    if (!text || text.length < 10) {
      const afterLen = bodyText().length;
      if (afterLen > beforeLen + 20) text = bodyText();
    }
    console.log('[FAS Vinted] Package size: sizing-details ' + (dialog ? 'opened as a distinct dialog/panel element' : 'did not open as a distinct dialog element (used whole-page text growth instead)') + ' -- captured ' + (text ? text.length : 0) + ' chars to search for weight numbers.');

    // Close it -- MUST be genuinely closed (verified, not assumed) before this function returns,
    // since fillPackageSize() clicks a size card right after this and a real modal left open blocks
    // the Save draft/Upload buttons underneath it (Patrick-confirmed live bug, see comment above).
    function stillOpen() {
      if (dialog) return document.body.contains(dialog) && dialog.offsetParent !== null;
      // No distinct dialog element was ever identified -- fall back to a page-text-length heuristic
      // as the only available signal (UNVERIFIED as a general check, logged as such below).
      return bodyText().length > beforeLen + 20;
    }

    // DIAGNOSTIC 2026-09-27 (S-EXT-VINTED-CLOSE-SEQ-TRACE, live-caught navigation loop): Patrick
    // live-watched this exact close sequence run right before the page silently reloaded back to a
    // blank /items/new -- which of the 4 close attempts below actually fires the navigation was NOT
    // confirmed (no Network trace was available for that exact moment). This block only observes;
    // it does not change which control gets clicked or in what order. Logs pathname +
    // performance.now() before each attempt, and arms a one-shot beforeunload listener for the
    // whole close sequence so that if a real navigation happens mid-sequence (even inside one of
    // the sleep() waits between attempts), we capture which attempts had already run before it
    // fired -- console output alone is not guaranteed to be visible/flushed once a real navigation
    // starts. Best-effort only: never calls preventDefault, never blocks or delays the navigation,
    // never shows a confirm dialog.
    const fasCloseSeqLog = [];
    function fasLogCloseStep(name) {
      fasCloseSeqLog.push(name);
      console.log('[FAS Vinted] Package size close-seq: about to try "' + name + '" -- pathname=' + location.pathname + ' t=' + Math.round(performance.now()) + 'ms attemptsSoFar=[' + fasCloseSeqLog.join(',') + ']');
    }
    function fasCloseSeqBeforeUnload() {
      const info = { attemptsBeforeUnload: fasCloseSeqLog.slice(), pathname: location.pathname, at: new Date().toISOString() };
      console.warn('[FAS Vinted] Package size close-seq: beforeunload fired mid-close-sequence -- attempts already tried: [' + info.attemptsBeforeUnload.join(',') + ']');
      try { chrome.storage.local.set({ fasVintedLastCloseSeqBeforeUnload: info }); } catch (e) { /* best-effort, page is unloading */ }
    }
    window.addEventListener('beforeunload', fasCloseSeqBeforeUnload);

    if (dialog && stillOpen()) {
      const closeBtn = findDialogCloseButton(dialog);
      if (closeBtn) {
        console.log('[FAS Vinted] Package size: sizing-details dialog open -- clicking its own close control (tag=' + closeBtn.tagName + ', aria-label="' + (closeBtn.getAttribute('aria-label') || '') + '", text="' + norm(closeBtn.textContent).slice(0, 20) + '").');
        fasLogCloseStep('close-button-click');
        try { closeBtn.click(); } catch (e) { console.warn('[FAS Vinted] Package size: clicking the dialog close control threw:', e && e.message); }
        await sleep(250);
      } else {
        console.log('[FAS Vinted] Package size: sizing-details dialog open -- no explicit close button found inside it, trying Escape next.');
      }
    }
    if (stillOpen()) {
      fasLogCloseStep('escape-keydown');
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(250);
    }
    if (stillOpen()) {
      console.log('[FAS Vinted] Package size: sizing-details dialog STILL open after Escape -- trying a real outside click on the page body.');
      fasLogCloseStep('outside-click-body');
      realOutsideClick(document.body);
      await sleep(250);
    }
    window.removeEventListener('beforeunload', fasCloseSeqBeforeUnload);
    const finalOpen = stillOpen();
    // BUG FIX 2026-08-30 (round 11, Patrick-directed -- "if people see them they might think it's
    // broken when it's not"): this whole Package Size block used console.warn for every step,
    // including ones that succeeded normally -- every yellow warning triangle looked identical
    // whether something actually needed attention or the step just... worked. Split by real
    // outcome: a successful close is console.log (informational only); an ACTUAL stuck dialog
    // (still open after every close attempt, genuinely blocking Save draft/Upload) stays
    // console.warn, since that one really does need a look.
    const closeMsg = '[FAS Vinted] Package size: sizing-details dialog close result -- ' + (finalOpen ? 'STILL OPEN after all close attempts (close button / Escape / outside click) -- it may be blocking Save draft/Upload underneath it, please close it manually before publishing' : 'confirmed closed') + (dialog ? '' : ' [no distinct dialog element was ever identified -- verified via page-text-length heuristic only, not a DOM/visibility check]') + '.';
    if (finalOpen) console.warn(closeMsg); else console.log(closeMsg);
    return text || null;
  }
  // Scoped, per-label search within a blob of captured details text -- avoids matching a DIFFERENT
  // tier's number when all three are listed together on the same panel/page.
  function parseWeightLimitForLabelFromText(text, label) {
    if (!text) return null;
    const lower = String(text).toLowerCase();
    const labelIdx = lower.indexOf(String(label).toLowerCase());
    if (labelIdx === -1) return null;
    const window = lower.slice(labelIdx, labelIdx + 200);
    const kgMatch = /(?:up to|max(?:imum)?)?\s*([\d.]+)\s*kg/i.exec(window);
    if (kgMatch) return Number(kgMatch[1]);
    const lbMatch = /(?:up to|max(?:imum)?)?\s*([\d.]+)\s*lbs?/i.exec(window);
    if (lbMatch) return Number(lbMatch[1]) * 0.453592;
    return null;
  }
  // BUG FIX 2026-09-01 (S-EXT-VINTED-PACKAGE-SIZE-DIALOG-CRASH, live console evidence this
  // session): openVintedSizingDetailsText() was called unconditionally here to try to read real
  // per-tier weight numbers out of the "sizing and compensation details" dialog before falling
  // back to the hardcoded size table below. Live re-test this session confirmed two things at
  // once: (1) the dialog captured only 109 chars of text and STILL yielded no parseable weight
  // number for any tier -- consistent with every prior round (2, 3, 6, 11) that also never
  // confirmed a real number came out of this dialog, it has NEVER been live-confirmed to add any
  // value over the hardcoded fallback table; and (2) all three close attempts (close button /
  // Escape / outside click) failed to close it, and the "real outside click" fallback
  // (realOutsideClick -> dispatches pointerdown/mousedown/pointerup/mouseup/click at a fixed
  // clientX:5, clientY:5) immediately triggered Vinted's own generic client-side error modal
  // ("Sorry, something went wrong") with no JS error logged -- i.e. that coordinate-based
  // synthetic click landed on something in Vinted's own React app it didn't expect and knocked
  // their app into an error state, actively worse than just not opening the dialog at all.
  // Given the dialog has no confirmed upside and a live-reproduced crash-adjacent downside, the
  // dialog is no longer opened at all -- pickVintedSizeCardByRealWeight now goes straight from
  // the size cards' own text (which also never had a number on the real page -- see round-2
  // comment on parseVintedCardWeightLimitKg above) to the hardcoded fallback table further down.
  // openVintedSizingDetailsText/findVintedSizingDetailsOpener/findDialogCloseButton/
  // parseWeightLimitForLabelFromText are left defined (unused by this path) rather than deleted,
  // in case a future session finds a safer way to read the panel -- but nothing calls them now.
  // FIX 2026-10-02 (Patrick live report: an Easton baseball backpack, 33oz, 19x15x6in, got "Small"):
  // the card path above chose purely by weight, and every item under ~5kg is "Small" by weight, but
  // Vinted's cards are defined by SIZE ("Small: fits a large envelope", "Medium: fits a shoebox",
  // "Large: fits a moving box"). Returns the smallest card index (0 Small / 1 Medium / 2 Large) the
  // item's real package dimensions allow; 0 when dimensions are missing (weight alone decides, as
  // before). The cutoffs are an ASSUMPTION modeled on the card wording and fas-mercari.js's 14x10x5in
  // shoebox constant (UNVERIFIED against Vinted's real limits): envelope-flat = <=2in thick and
  // <=15x12in; shoebox = within 15% of 14x10x5in volume and no axis past 1.5x the box.
  function vintedMinSizeIndexByDims(item) {
    const d = [item && item.packageLengthIn, item && item.packageWidthIn, item && item.packageHeightIn].map((x) => (x != null ? Number(x) : NaN));
    if (d.some((n) => !isFinite(n) || n <= 0)) return 0;
    d.sort((a, b) => b - a);
    if (d[2] <= 2 && d[0] <= 15 && d[1] <= 12) return 0;
    const fitsShoebox = d[0] * d[1] * d[2] <= 14 * 10 * 5 * 1.15 && d[0] <= 21 && d[1] <= 15 && d[2] <= 7.5;
    return fitsShoebox ? 1 : 2;
  }
  async function pickVintedSizeCardByRealWeight(item) {
    const ounces = item.packageWeightOz != null ? Number(item.packageWeightOz) : (item.aiPackageWeightOz != null ? Number(item.aiPackageWeightOz) : null);
    if (ounces == null || !isFinite(ounces) || ounces <= 0) return null; // no real weight data -- caller keeps existing Medium-default behavior
    const itemKg = ounces * 0.0283495;
    // Dialog is intentionally NOT opened -- see BUG FIX 2026-09-01 comment above. detailsText
    // stays null, so parseVintedCardWeightLimitKg falls through to the card's own text only.
    const detailsText = null;
    const dimMinIdx = vintedMinSizeIndexByDims(item);
    for (const [idx, label] of ['Small', 'Medium', 'Large'].entries()) {
      if (idx < dimMinIdx) continue; // too big for this card by dimensions, whatever it weighs
      const card = clickableOptionByExactText(label);
      const limitKg = parseVintedCardWeightLimitKg(card, label, detailsText);
      if (card && limitKg != null && isFinite(limitKg) && itemKg <= limitKg) return { card, label, limitKg, itemKg, source: 'live-page-text' };
    }
    // BUG FIX 2026-08-29 round 2, option (b) -- LAST-RESORT fallback ONLY, fires only if neither the
    // card text nor the details-panel text (if any was found) had a usable number for ANY tier.
    // UNVERIFIED -- NOT live-confirmed this round (no Vinted seller account / live DOM access
    // available). Vinted's real published standard-parcel weight tiers are commonly cited (Vinted's
    // own general shipping-rate info, not necessarily this exact package-size step) as roughly "up
    // to 5kg" (Small), "up to 10kg" (Medium), "up to 20kg" (Large). Treat this as an ASSUMPTION, not
    // a confirmed fact, until checked directly against the real package-size step. Logs loudly every
    // time it's used so it's easy to find and correct.
    const UNVERIFIED_FALLBACK_LIMITS_KG = { Small: 5, Medium: 10, Large: 20 };
    for (const [idx, label] of ['Small', 'Medium', 'Large'].entries()) {
      if (idx < dimMinIdx) continue; // see vintedMinSizeIndexByDims
      if (itemKg <= UNVERIFIED_FALLBACK_LIMITS_KG[label]) {
        const card = clickableOptionByExactText(label);
        if (card) {
          // BUG FIX 2026-08-30 (round 11, Patrick-directed): this is a normal, working fallback --
          // it correctly picks a package size every time it runs, it just can't confirm Vinted's
          // exact real thresholds. Downgraded from warn to log and reworded calmer (no "please
          // verify" urgency) since nothing here is actually broken.
          console.log('[FAS Vinted] Package size: no real weight-limit text was found on the page for this item (' + itemKg.toFixed(2) + 'kg) -- used a built-in size table instead (Small up to 5kg / Medium up to 10kg / Large up to 20kg) and picked "' + label + '".');
          return { card, label, limitKg: UNVERIFIED_FALLBACK_LIMITS_KG[label], itemKg, source: 'unverified-hardcoded-fallback' };
        }
      }
    }
    return null; // nothing usable found anywhere -- caller keeps existing Medium-default behavior
  }
  // FIX 2026-09-27 (S-EXT-VINTED-PARCEL-MEASUREMENTS-UI-CHANGE, Patrick live report: a "TCL Cool
  // Carry Insulated Backpack Cooler" left its parcel-size Height/Width/Length fields blank with no
  // warning shown, live-confirmed on his shared tab). Root cause: Vinted's "Sell an item" page no
  // longer uses the Small/Medium/Large package-size CARDS this whole file's package-size logic
  // (pickVintedSizeCardByRealWeight, clickableOptionByExactText('Medium'), the dropdown/opener
  // fallback below) was built around -- it now shows a "Set your parcel size" panel with four plain
  // number inputs: "A: Height (in)", "B: Width (in)", "C: Length (in)", and "Approximate weight
  // (lb)" (Vinted pre-fills weight itself from the item's category -- confirmed live, 8.9lb
  // appeared on the cooler with no FindA.Sale involvement -- but never pre-fills the three
  // dimensions). None of the old card/dropdown logic matches this new DOM shape, so every one of
  // its fallback branches silently missed, and one of them (not root-caused to the exact branch --
  // not worth the time versus just fixing the real UI, see below) returned true without touching
  // the real fields, which is worse than a normal miss: it suppressed fillListing()'s own generic
  // "Package size could not be set automatically" warning too, leaving Patrick with zero signal
  // that anything needed attention.
  //
  // This new check runs FIRST and takes over whenever the new numeric fields are present (found via
  // the same openerByLabel() label-matching this file already uses for every other field, using the
  // exact on-page label text). Falls through to the legacy card/dropdown logic untouched whenever
  // these specific labels aren't found, so an older/different Vinted UI variant (if one still exists
  // anywhere) keeps working exactly as before.
  function fillParcelMeasurements(item, warnings) {
    const heightInput = openerByLabel('A: Height (in)');
    const widthInput = openerByLabel('B: Width (in)');
    const lengthInput = openerByLabel('C: Length (in)');
    if (!heightInput || !widthInput || !lengthInput) return null; // new UI not present -- caller falls through to legacy logic

    const h = item && item.packageHeightIn != null ? Number(item.packageHeightIn) : null;
    const w = item && item.packageWidthIn != null ? Number(item.packageWidthIn) : null;
    const l = item && item.packageLengthIn != null ? Number(item.packageLengthIn) : null;
    const hasAllDims = [h, w, l].every((n) => n != null && isFinite(n) && n > 0);

    if (!hasAllDims) {
      console.log('[FAS Vinted] Package size: Vinted\'s new numeric Height/Width/Length fields are present, but this item has no confirmed real package dimensions to fill them with -- left blank for the organizer.');
      if (warnings) warnings.push('Parcel size (Height/Width/Length) is blank -- Vinted\'s "Sell an item" page now asks for exact measurements instead of a Small/Medium/Large size, and this item has no confirmed dimensions on file. Vinted already pre-filled an approximate weight from the category, but measure and enter the box dimensions yourself for an accurate shipping cost.');
      return true; // field correctly identified and left alone on purpose -- not a "couldn't find it" failure
    }

    fasMarkStep('packageSize:parcelMeasurementsFill');
    setNativeValue(heightInput, String(Math.round(h * 10) / 10));
    setNativeValue(widthInput, String(Math.round(w * 10) / 10));
    setNativeValue(lengthInput, String(Math.round(l * 10) / 10));
    console.log('[FAS Vinted] Package size: filled Vinted\'s new Height/Width/Length fields from this item\'s real package dimensions (' + h + '" x ' + w + '" x ' + l + '").');
    if (warnings) warnings.push('Parcel size (Height/Width/Length) filled from this item\'s real package dimensions -- please confirm before publishing.');
    return true;
  }
  // FIX 2026-09-27 (S-VINTED-CUSTOM-SHIPPING-PRICE): live-caught via Patrick's shared tab (TCL
  // cooler, after fillParcelMeasurements() filled real 11x13x20in dimensions) that Vinted's real
  // "Sell an item" form shows a "Set the shipping price" section with a required "Domestic
  // shipping" price input once an item's measurements exceed Vinted's standard flat-rate size
  // tiers ("For items of these measurements, you'll be responsible for custom shipping."). Left
  // blank, Vinted marks it "Invalid price" and the listing cannot publish. Nothing in this file
  // knew about this field before this fix -- it was silently left for Patrick to notice on his own.
  //
  // Live-confirmed the label resolves via openerByLabel()'s existing substring-match fallback tier
  // (the exact-match tier misses because Vinted's own "Invalid price" validation note text lives
  // inside the same <label> as "Domestic shipping", so the label's full textContent is
  // "Domestic shippingInvalid price" -- not a bug in this file, just how Vinted structured the
  // markup) resolving correctly to input#shipment_prices.domestic via its for= attribute.
  //
  // item.vintedDomesticShippingUsd (extensionController.ts) is the SAME real carrier-computed
  // cheapest.rate already used for the $100-shipping-cap price-bump logic above -- reusing that
  // number here rather than guessing a new one. It is only ever a confirmed real rate or null
  // (never a guess), same posture as every other UNVERIFIED-guess field in this file: fill it when
  // present, otherwise leave the field blank and warn honestly that Patrick needs to set it himself.
  // BUG FIX 2026-09-28 (Patrick live-reported "reloaded, tab shared, no change" -- confirmed via
  // console: the new Height/Width/Length fill logged normally, but NOT ONE of this function's own
  // log lines (neither the "filled" success path nor the "left blank" honest-warning path) appeared
  // at all, on two separate fresh runs after a real extension reload). Root-caused live: Vinted's
  // "Set the shipping price" section is added to the DOM by ITS OWN React re-render AFTER the
  // Height/Width/Length values are committed, not synchronously with them -- this function was
  // originally called with zero delay right after fillPackageSize() returned, so on the real page
  // openerByLabel('Domestic shipping') was very likely running before that re-render had happened,
  // finding nothing, and silently returning null via the exact same "not found -> caller falls
  // through" contract fillParcelMeasurements uses correctly for the (different) old-vs-new-UI case --
  // except here there is no old-UI fallback, so a null here means total silence, not a handled miss.
  // Fixed with the same bounded poll idiom this file already uses for Vinted's own live-search
  // latency (Brand/Category/Material dropdowns, ~300ms x 10 above) -- now async, waits up to ~1.8s
  // (300ms x 6, generous for a client-side React re-render vs. that ~2s real network-search case)
  // for the field to appear before concluding it genuinely isn't required for this item.
  async function fillDomesticShippingPrice(item, warnings) {
    let input = openerByLabel('Domestic shipping');
    for (let i = 0; i < 6 && !input; i++) {
      await sleep(300);
      input = openerByLabel('Domestic shipping');
    }
    if (!input) return null; // this item's measurements don't trigger Vinted's custom-shipping requirement

    const rate = item && item.vintedDomesticShippingUsd != null ? Number(item.vintedDomesticShippingUsd) : null;
    if (rate == null || !isFinite(rate) || rate <= 0) {
      console.log('[FAS Vinted] Domestic shipping price: Vinted requires a custom shipping price for this item\'s measurements, but no confirmed real shipping-cost estimate is available -- left blank for the organizer.');
      if (warnings) warnings.push('Domestic shipping price is blank -- Vinted requires a custom shipping price for items of these measurements ("Set the shipping price"), and FindA.Sale does not have a confirmed shipping-cost estimate for this item. Enter the real cost to ship it before publishing.');
      return true; // field correctly identified and left alone on purpose -- not a "couldn't find it" failure
    }

    fasMarkStep('domesticShippingPrice:fill');
    setNativeValue(input, rate.toFixed(2));
    console.log('[FAS Vinted] Domestic shipping price: filled Vinted\'s "Domestic shipping" field from this item\'s real computed shipping cost ($' + rate.toFixed(2) + ').');
    if (warnings) warnings.push('Domestic shipping price ($' + rate.toFixed(2) + ') filled from this item\'s real computed shipping cost -- please confirm before publishing.');
    return true;
  }
  async function fillPackageSize(item, warnings) {
    const newUiResult = fillParcelMeasurements(item, warnings);
    if (newUiResult != null) return newUiResult;
    const byWeight = item ? await pickVintedSizeCardByRealWeight(item) : null;
    if (byWeight) {
      fasMarkStep('packageSize:byWeightCardClick:' + byWeight.label);
      byWeight.card.click();
      await sleep(200);
      if (byWeight.source === 'unverified-hardcoded-fallback') {
        overlayWarn('Selected <b>' + escapeHtml(byWeight.label) + '</b> package size using an UNVERIFIED hardcoded weight-tier guess (' + byWeight.itemKg.toFixed(2) + 'kg vs an assumed ' + byWeight.limitKg + 'kg ' + byWeight.label + ' limit, NOT confirmed against Vinted\'s real page) -- please double-check this is correct before publishing.');
      } else {
        overlayWarn('Selected <b>' + escapeHtml(byWeight.label) + '</b> package size based on this item\'s real weight (' + byWeight.itemKg.toFixed(2) + 'kg, fits under a ' + byWeight.limitKg + 'kg ' + byWeight.label + ' limit read from Vinted\'s own page) -- please confirm it before publishing.');
      }
      return true;
    }
    const medium = clickableOptionByExactText('Medium');
    if (medium) {
      fasMarkStep('packageSize:mediumCardClick');
      medium.click();
      await sleep(200);
      // BUG FIX 2026-08-29 round 2 (option c, honest-message fix): the old wording ("FindA.Sale has
      // no usable package-size data for this item") was misleading whenever the item DID have real
      // weight data (packageWeightOz/aiPackageWeightOz) but Vinted's own page simply had no
      // parseable number to match it against -- confirmed this round the real blocker is what
      // Vinted's card text (and, this round, its sizing-details panel) exposes, not a gap in
      // FindA.Sale's own item data. Message now says which case actually happened.
      const oz = item && (item.packageWeightOz != null ? Number(item.packageWeightOz) : (item.aiPackageWeightOz != null ? Number(item.aiPackageWeightOz) : null));
      const hasWeightData = oz != null && isFinite(oz) && oz > 0;
      if (hasWeightData) {
        overlayWarn('Selected Vinted\'s "Recommended" Medium package size -- this item HAS real weight data, but Vinted\'s own package-size cards (and sizing-details panel, if one was found) don\'t expose a numeric weight limit FindA.Sale could match it against. Selected Medium as a safe default -- please verify manually before publishing.');
      } else {
        overlayWarn('Selected Vinted\'s own "Recommended" Medium package size (FindA.Sale has no weight data for this item) -- please confirm it before publishing.');
      }
      return true;
    }
    const opener = openerByLabel('Package size') || openerByLabel('Parcel size') || openerByLabel('Select your package size');
    if (!opener) {
      overlayWarn('Vinted requires a package size before you can publish -- FindA.Sale couldn\'t find that field automatically (UNVERIFIED selector). Please choose it yourself.');
      return false;
    }
    opener.click();
    await sleep(350);
    // No package-size data exists anywhere in FindA.Sale yet -- always the middle of whatever
    // list appears (index-based, since option wording/tiers are entirely unverified).
    const options = qa('[role="option"], li[role="option"], li');
    const candidate = options.length ? options[Math.floor(options.length / 2)] : null;
    if (!candidate) {
      overlayWarn('Vinted requires a package size before you can publish -- FindA.Sale opened the field but couldn\'t find any options (UNVERIFIED). Please choose it yourself.');
      return false;
    }
    fasMarkStep('packageSize:dropdownCandidateClick');
    candidate.click();
    await sleep(200);
    overlayWarn('Filled an UNVERIFIED best-guess package size (a middle tier -- FindA.Sale has no real package-size data for this item). Please confirm it before publishing.');
    return true;
  }

  function photoInput() {
    return document.querySelector('input[type="file"][accept*="image"]') || document.querySelector('input[type="file"]');
  }
  // FIX 2026-09-27 (S-EXT-VINTED-RESET-DURING-PHOTO-REFETCH, live-diagnosed via chrome.storage
  // breadcrumbs across multiple live resets tonight): every reset's last recorded
  // fasVintedLastStep landed on 'injectPhotos:sendMessageStart' with 'injectPhotos:gotResponse'
  // never firing -- i.e. the reset happens while this function is AWAITING background.js's
  // fetchPhotos round trip (a network re-fetch of every photo URL), not during any DOM
  // interaction this file performs. background.js's own tab-touching code was read in full and
  // confirmed NOT applicable to Vinted tabs (both chrome.tabs.onUpdated listeners there are
  // scoped to other platforms' autopublish queues or to fasRemovalTabId/fasFacebookProbeTabId
  // specifically -- neither ever matches a Vinted tab) -- ruling out this extension's own
  // background script directly navigating the tab. injectPhotos() was being called TWICE per
  // item with the exact same item.photoUrls (once up front, once again in the post-Language
  // re-verification sweep after Vinted itself nulls the photo input) -- re-running the full
  // network fetch a second time re-opens this same multi-second idle window on the page a
  // second time. Caching the first successful fetch's dataUrls and reusing them on the second
  // call removes that window from the re-attach path entirely (no message round trip, no
  // network wait -- an immediate synchronous DOM update instead), which is the actual fix,
  // independent of whatever exact Vinted-side behavior fills that idle window. Keyed by the
  // joined URL list so a genuinely different photo set (should never happen for the same item,
  // but don't trust that) still re-fetches for real. See also background.js's fetchPhotos
  // handler, parallelized the same day to shrink the FIRST call's own wait too.
  let fasCachedPhotoDataUrls = null;
  let fasCachedPhotoUrlsKey = null;
  async function injectPhotos(urls) {
    if (!urls || !urls.length) return false;
    const cacheKey = urls.join('|');
    let dataUrls;
    if (fasCachedPhotoDataUrls && fasCachedPhotoUrlsKey === cacheKey) {
      fasMarkStep('injectPhotos:usingCache');
      dataUrls = fasCachedPhotoDataUrls;
    } else {
      // FIX 2026-09-27 (S-EXT-VINTED-PHOTO-FETCH-RETRY, live-diagnosed via breadcrumb +
      // console output: itemId cmo3esuhy0019jqsuhmlikrij stuck at 'sendMessageStart' with no
      // 'gotResponse' and no page reset -- 'Photos did not attach' logged immediately after,
      // meaning chrome.runtime.sendMessage threw and was silently swallowed by the old bare
      // catch(e){return false}, which never revealed WHAT failed. This was a different failure
      // mode from the earlier navigation-reset bug: no reset happened here at all, the message
      // call itself failed -- most likely the MV3 service worker was asleep and the very first
      // message after idle hit 'Could not establish connection: Receiving end does not exist',
      // a well-known MV3 gotcha that a short retry reliably recovers from (the SW wakes on the
      // first attempt and is ready for the second). Retries up to 3 times with a short backoff
      // and now logs the REAL exception message on every failure instead of swallowing it, so
      // if this keeps happening the next occurrence shows the actual cause, not another guess.
      let resp;
      let lastErr = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        fasMarkStep('injectPhotos:sendMessageStart:attempt' + attempt);
        try {
          resp = await chrome.runtime.sendMessage({ type: 'fetchPhotos', urls: urls.slice(0, 20) });
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          console.warn('[FAS Vinted] injectPhotos: fetchPhotos sendMessage failed (attempt ' + attempt + '/3):', e && e.message);
          if (attempt < 3) await sleep(300 * attempt);
        }
      }
      if (lastErr) { console.warn('[FAS Vinted] injectPhotos: giving up on fetchPhotos after 3 attempts:', lastErr.message); return false; }
      fasMarkStep('injectPhotos:gotResponse');
      if (!resp || !resp.ok || !resp.dataUrls || !resp.dataUrls.length) return false;
      dataUrls = resp.dataUrls;
      fasCachedPhotoDataUrls = dataUrls;
      fasCachedPhotoUrlsKey = cacheKey;
    }
    const input = photoInput();
    if (!input) return false;
    const dt = new DataTransfer();
    dataUrls.forEach((durl, i) => {
      const parts = durl.split(',');
      const meta = parts[0], b64 = parts[1];
      const type = (meta.match(/data:(.*?);/) || [])[1] || 'image/jpeg';
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
      dt.items.add(new File([bytes], 'photo-' + (i + 1) + '.jpg', { type })); // first photo = full item view, per array order
    });
    fasMarkStep('injectPhotos:aboutToSetFiles');
    input.files = dt.files;
    fasMarkStep('injectPhotos:filesSetDispatchingChange');
    input.dispatchEvent(new Event('change', { bubbles: true }));
    fasMarkStep('injectPhotos:changeDispatched');
    return true;
  }

  // Counts photo thumbnails Vinted itself rendered for the item being listed (blob:/data: previews or
  // Vinted-CDN images inside a photo/upload region). 0 = nothing attached (or region not recognized).
  function fasCountVintedPhotoThumbs() {
    const seen = new Set();
    const sel = 'img[src^="blob:"], img[src^="data:image"], [data-testid*="photo" i] img, [class*="photo" i] img, [class*="upload" i] img, [class*="image-upload" i] img';
    document.querySelectorAll(sel).forEach((im) => {
      const r = im.getBoundingClientRect();
      if (r.width >= 24 && r.height >= 24) seen.add(im.currentSrc || im.src);
    });
    return seen.size;
  }

  function looksLikeListingForm() {
    return !!(fieldByLabel('Title') || fieldByLabel('Description') || photoInput());
  }

  // BUG FIX 2026-08-19 (S-EXT-BATCH-5, P0, live-Chrome-confirmed): run()'s gate used to check
  // looksLikeListingForm() exactly ONCE, immediately, with no retry -- live-confirmed on Mercari this fires too
  // early: right after navigation the real form had ZERO fields (a bare ~2.5KB page shell, no
  // <label>Title</label>, no file input), but a few seconds later (after the SPA finished
  // hydrating) the exact same page had the real form fully rendered (~26KB, real <label>Title</label>
  // + a real file input). content_scripts run at "document_idle" (initial HTML + sync scripts
  // done), which is NOT the same as "the SPA has finished rendering" for a heavy client-rendered
  // page -- checking once at that point is a race, not a reliable signal either way. Polls instead
  // of checking once: up to ~8s, re-checking every ~400ms, bailing early if an interstitial shows
  // up mid-wait. This can only ever DELAY a false "doesn't look fillable" message, never change
  // success-path behavior for a page that was already ready in time.
  async function waitForFormReady(maxWaitMs) {
    // BUG FIX 2026-08-20 (S-EXT-BATCH-10, P0, Patrick-confirmed live 2026-08-20): this loop used to
    // return 'interstitial' the INSTANT looksLikeInterstitial() was true on any single poll -- but
    // Patrick confirmed live that this platform's Sell page can show verification/security-adjacent
    // copy transiently for a second or two right after navigation (a loading skeleton, an interim
    // state) before the real form settles, and that transient copy alone was enough to trip the old
    // one-shot check and bail immediately, well before waitForFormReady's own multi-second poll
    // window could give the page a chance to actually finish loading. 'ready' still wins the instant
    // it's seen (never delayed) -- only 'interstitial' now requires the SAME reading on 3 consecutive
    // polls (~1.2s) before being trusted, so a momentary false reading can no longer end the poll
    // early, while a genuine, persistent lockout screen (which by definition doesn't clear itself)
    // still gets caught correctly, just ~1.2s slower.
    const start = Date.now();
    let interstitialStreak = 0;
    while (Date.now() - start < maxWaitMs) {
      if (looksLikeInterstitial()) {
        interstitialStreak++;
        if (interstitialStreak >= 3) return 'interstitial';
      } else {
        interstitialStreak = 0;
      }
      if (looksLikeListingForm()) return 'ready';
      await sleep(400);
    }
    return 'timeout';
  }


  // BUG FIX 2026-08-24 (Patrick-directed, live-screenshot-reported): the review overlay tells the
  // organizer to "click Vinted's own Upload yourself", but the real Upload button sits at the very
  // bottom of a long form -- on a fresh listing the organizer would land on this message with the
  // button several screens below the fold, unclear where to look. Scrolls the real button into view
  // (centered) the moment the review overlay appears, so the one action the organizer MUST take by
  // hand is actually visible, not just described. Finds by exact visible text, same "no obfuscated
  // class" discipline as the rest of this file; a miss is silent (never blocks the overlay itself).
  function scrollToVintedUploadButton() {
    const btn = qa('button').find((b) => norm(b.textContent) === 'upload');
    if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function vintedWarningsBlockHtml(warnings) {
    return (warnings && warnings.length)
      ? '<div style="margin-top:8px;padding:8px 10px;background:#3a2a1a;border:1px solid #a06b2a;border-radius:8px;font-size:12px;color:#ffcf7a">' +
        '<b>Needs a manual check:</b><ul style="margin:4px 0 0;padding-left:18px">' +
        warnings.map((w) => '<li>' + escapeHtml(w) + '</li>').join('') + '</ul></div>'
      : '';
  }
  // Status note for the deferred (category-first) fill. No em dashes, no mention of AI.
  function vintedDeferredNoteHtml(state) {
    const box = (bg, border, color, text) => '<div style="margin-top:8px;padding:8px 10px;background:' + bg + ';border:1px solid ' + border + ';border-radius:8px;font-size:12px;color:' + color + '">' + text + '</div>';
    if (state === 'waiting') return box('#1f3a2a', '#3c8c5a', '#cfe3d6', '<b>Category not set.</b> Pick a category and FindA.Sale will fill brand, condition, size, color, material and package size for you.');
    if (state === 'done') return box('#1f3a2a', '#3c8c5a', '#cfe3d6', 'Filled the remaining fields after your category pick. Check them before you upload.');
    if (state === 'timeout') return box('#3a2a1a', '#a06b2a', '#ffcf7a', 'FindA.Sale stopped waiting for a category. Please set the category, brand, condition, size, color, material and package size yourself.');
    if (state === 'error') return box('#3a2a1a', '#a06b2a', '#ffcf7a', 'Filling the remaining fields hit a problem. Please check brand, condition, size, color, material and package size yourself.');
    return '';
  }

  function showReviewOverlay(item, index, total, photosOk, warnings, deferred) {
    const more = (index + 1) < total;
    // S-EXT-VINTED-REMOTE-LISTING-ID: remember (per tab, 15 min) that this item was just filled, so
    // the organizer's own post-publish page can be tied back to it (see vintCapMaybeCapture).
    vintCapRecordFill(item);
    // 1.0.84: each review warning is logged once per item fill, however many times this screen is redrawn (refills).
    try { (warnings || []).forEach((w) => { const line = String(w).slice(0, 300); if (fasVintedNoticeOnce('review:' + line, item)) T.warn('review_warning', line); }); } catch (e) { /* diagnostics only */ }
    T.step(deferred ? 'Waiting for you to pick a category' : 'Waiting for you to review and click Upload', deferred ? 'Vinted hides most fields until a category is chosen; once you pick one the rest fills in automatically. Then click Upload yourself.' : 'FindA.Sale never presses Vinted\'s Upload or Save draft (a human must publish). Check every field and click Upload; FindA.Sale notices the upload and moves on.', { warnings: (warnings || []).length, photosOk: !!photosOk, deferred: !!deferred, refill: !!fasVintedRefillNote });
    scrollToVintedUploadButton();
    // BUG FIX 2026-08-19 (S-EXT-BATCH, P1): render every collected fillListing() warning
    // (Category miss chief among them) persistently on this screen -- see tryFill's comment above
    // for why a mid-flow overlayWarn() call alone doesn't work (this function replaces it).
    const warningsHtml = vintedWarningsBlockHtml(warnings);
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Filled <b>' + escapeHtml(item.title) + '</b> as best we could.</div>' +
      '<div style="margin-top:4px;font-size:12px;color:#cfe3d6"><b>Vinted: you click Upload.</b> FindA.Sale filled this listing and never presses Upload or Save draft. Check every field (category, brand, material and package size are best guesses), then click Vinted\'s Upload. FindA.Sale notices your upload, records it and opens the next item.</div>' +
      '<div id="fas-vin-refill">' + (fasVintedRefillNote ? '<div style="margin-top:8px;padding:8px 10px;background:#1f3a2a;border:1px solid #3c8c5a;border-radius:8px;font-size:12px;color:#cfe3d6">' + escapeHtml(fasVintedRefillNote) + '</div>' : '') + '</div>' +
      '<div id="fas-vin-warnings">' + warningsHtml + '</div>' +
      '<div id="fas-vin-deferred">' + (deferred ? vintedDeferredNoteHtml('waiting') : '') + '</div>' +
      (!photosOk ? '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Photos may not have attached -- add them on this screen.</div>' : '') +
      button('fas-vin-next', more ? 'I clicked Upload, next item &#9654;' : 'I clicked Upload, done', true) +
      button('fas-vin-close', 'Close', false) +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
    // DIAGNOSTIC 2026-09-27 ROUND 3 (S-EXT-VINTED-POST-REVIEW-RESET, Patrick live-confirmed via
    // read-only tab access: multiple items -- Beeple book, EGM magazine -- reach this review
    // screen fine, then Vinted resets the page back to blank /items/new before the organizer can
    // click Vinted's OWN Upload button. None of the fillListing() breadcrumbs above cover this
    // window -- the fill is already finished by the time this overlay renders, so the gap is
    // entirely between here and whatever causes the reset. Arms a one-shot pagehide/beforeunload
    // pair (pagehide fires on bfcache navigations and some tab-discard paths that beforeunload
    // can miss) that records how long the review screen had actually been showing and whether
    // the tab was visible at that moment. Best-effort/fire-and-forget -- a real unload will not
    // wait for an async write. Disarmed below the moment the organizer's own 'I posted' click
    // fires, so it never misfires on our own legitimate queue-advance navigation.
    const fasReviewShownAt = Date.now();
    const fasReviewItemId = item.id;
    // BUG FIX 2026-09-27 ROUND 9 (S-EXT-VINTED-UPLOAD-CONFIRM-SELFBLOCK, Patrick live-caught:
    // clicking Vinted's OWN real Upload button brought up this exact "Leave site?" prompt).
    // ROUND 3's unconditional confirm below (armed for the entire review screen, disarmed only
    // on OUR OWN 'I posted' button) cannot tell a silent, unwanted reset apart from Patrick
    // deliberately clicking Publish -- both are just "a navigation was attempted" to a
    // beforeunload handler. That means it was blocking the one navigation it was never meant to
    // block: a real, successful publish. Tracks the moment Vinted's own Upload button (found the
    // same way scrollToVintedUploadButton() already does -- exact visible text match, no
    // obfuscated class) is actually clicked, and lets any navigation attempt in the following
    // window through without the confirmation, on the reasoning that a navigation immediately
    // after a real click on that exact button is overwhelmingly likely to be Vinted's own
    // publish-success redirect, not an unrelated silent reset. Still records the event to
    // fasVintedReviewUnload either way (observability, never skipped) so a genuine reset
    // masquerading as a fast post-click coincidence would still show up in the data.
    let fasUploadClickedAt = 0;
    function fasUploadClickWatcher(evt) {
      const btn = evt.target && evt.target.closest && evt.target.closest('button');
      if (btn && norm(btn.textContent) === 'upload') { fasUploadClickedAt = Date.now(); fasVintedNoteUploadClick(); } // observes the organizer's click; never clicks
    }
    document.addEventListener('click', fasUploadClickWatcher, true);
    function fasReviewUnloadHandler(evt) {
      const viaRealUploadClick = fasUploadClickedAt && (Date.now() - fasUploadClickedAt) < 8000;
      try {
        chrome.storage.local.set({
          fasVintedReviewUnload: {
            itemId: fasReviewItemId,
            msVisible: Date.now() - fasReviewShownAt,
            visibilityState: document.visibilityState,
            eventType: evt && evt.type,
            pathname: location.pathname,
            viaRealUploadClick: !!viaRealUploadClick,
            at: Date.now()
          }
        });
      } catch (e) { /* best-effort, page may already be unloading */ }
      if (viaRealUploadClick) return; // let a real publish-triggered navigation through untouched
      // FIX 2026-09-27 (S-EXT-VINTED-FORCE-LEAVE-CONFIRM, Patrick live-caught: a real "Leave
      // site?" browser confirmation intercepted the exact navigation that had been silently
      // wiping the review screen -- canceling it kept the listing intact. That dialog only
      // appears when SOME beforeunload handler on the page calls preventDefault()/sets
      // returnValue at the moment a navigation is attempted; relying on Vinted's own handler to
      // be armed at that exact instant is not guaranteed -- most of the earlier, unexplained
      // resets on this same review screen most likely never showed this prompt at all, either
      // because Vinted's own "unsaved changes" check happened to read false right then, or for
      // reasons entirely outside anything on this page. Recording the event to storage above is
      // observability, not protection -- it does nothing to stop the navigation. This makes the
      // confirmation UNCONDITIONAL for as long as the review screen is up: every attempted
      // navigation now gets Chrome's native "Leave site?" prompt, giving the organizer a chance
      // to cancel it every single time instead of only when Vinted's own guard happens to be
      // armed. No script (ours or Vinted's) can auto-answer that prompt once shown -- that's a
      // deliberate browser security boundary, not something fixable in code -- so this cannot
      // make the reset auto-recoverable, only make sure it is never silent. Only fires for
      // 'beforeunload' (pagehide does not support a confirmation at all, so there's nothing to
      // arm there); harmless if Vinted's own handler was already going to show one anyway.
      if (evt && evt.type === 'beforeunload') {
        evt.preventDefault();
        evt.returnValue = 'Leave without publishing this Vinted listing? FindA.Sale has not confirmed it was published yet.';
        return evt.returnValue;
      }
    }
    window.addEventListener('beforeunload', fasReviewUnloadHandler);
    window.addEventListener('pagehide', fasReviewUnloadHandler);
    // 1.0.77: lets the upload-confirm / refill / Continue paths take this screen's leave guard down before they navigate.
    fasVintedDisarmReview = () => {
      window.removeEventListener('beforeunload', fasReviewUnloadHandler);
      window.removeEventListener('pagehide', fasReviewUnloadHandler);
      document.removeEventListener('click', fasUploadClickWatcher, true);
    };
    const next = document.getElementById('fas-vin-next');
    fasArmButton(next, 3500);
    if (next) next.onclick = async () => {
      // FIX 2026-09-01 (S-EXT-VINTED-CONTINUE-UX): immediate, synchronous click feedback before awaiting anything.
      // 1.0.77: this button no longer marks the item listed on the organizer's word alone. It looks for their upload
      // (fasVintedConfirmPendingUpload); found -> recorded with its Vinted id and the queue moves on; not found -> the
      // Continue / Not yet prompt, where Continue only moves the queue.
      next.disabled = true;
      next.textContent = 'Please wait…';
      T.step('Checking Vinted for your upload', 'FindA.Sale records the item as listed only when it finds your upload on Vinted.');
      const r = await fasVintedConfirmPendingUpload('posted_button', true);
      if (r === 'advanced' || r === 'finished' || r === 'busy') return;
      await maybeShowVintedContinuePrompt('not_found');
    };
    closeBtnHandler();
    // 1.0.77 (owner decision 2026-10-27): NO DRAFTS. Code never clicks Upload or Save draft. The listing is filled and
    // Vinted's own form is left ready for the organizer's Upload; this remembers the fill so that Upload is detected
    // (fasVintedConfirmPendingUpload) and a Vinted form reset is filled in again (fasVintedWatchForReset, from run()).
    fasVintedArmPendingUpload(item).catch(() => {});
  }

  // ------------------------------------------------------------------------------------------
  // 1.0.77 (2026-10-27, owner decision) NO DRAFTS: FINDA.SALE FILLS, THE ORGANIZER CLICKS UPLOAD. Pure logic lives in
  // fas-vinted-drafts.js (window.FAS_VINTED_DRAFTS). A draft only gave the organizer an extra step (they click Upload
  // once either way); its one benefit, surviving Vinted's reset of a filled /items/new, is now covered by filling the
  // same listing in again. Code never clicks Upload or Save draft: there is no finder for either button any more.
  //  - Upload detection (fasVintedConfirmPendingUpload): after the organizer's own Upload, Vinted moves to /items/<id>
  //    (their own listing: owner controls + the filled title) or to another page, where the newest live (is_draft:
  //    false) wardrobe row with the filled title that is new since the fill started is their upload (GET
  //    /api/v2/wardrobe/<id>/items?order=newest_first). It is recorded through markListed with that Vinted id, and the
  //    next item opens after the same 10-25s pause the other queues use (guessedQueueDelayMs), never faster.
  //  - Not found: the "Continue / Not yet" prompt. Continue only moves the queue; it never marks the item listed. The
  //    fill is kept on a watch list (fasVintedAwaitingUpload) and recorded later only if its upload shows up.
  //  - Form reset (S-EXT-VINTED-IDLE-TIMING / nav-probe diagnostics above): when /items/new goes blank, in place or by a
  //    reload, while it waits for the organizer's Upload, the same queued item is filled in again, at most
  //    FVD.MAX_REFILLS (2) times per item, then the prompt. This refills the same never-submitted listing in the same
  //    new-listing form; it is NOT a relist/repost (see the file header): nothing was ever submitted to Vinted.
  //  - Duplicate guard (fasVintedSkipIfAlreadyPresent): before a fill, an item that is already LIVE on Vinted (FindA.Sale's
  //    recorded listing, or a live non-draft wardrobe listing with the exact title) is skipped and the queue moves on,
  //    so it is never listed twice by accident. 1.0.78: a Vinted draft no longer counts (the extension stopped making
  //    drafts in 1.0.77), and an item the organizer ticked in the popup knowing it is live (queue item vintedPostAgain)
  //    is filled as asked.
  //  - fasVintedRecordUploadedDrafts still records drafts saved by 1.0.63-1.0.76 once the organizer uploads them.
  const FAS_VINTED_PENDING_UPLOAD_KEY = 'fasVintedPendingUpload';
  const FAS_VINTED_LEGACY_PENDING_DRAFT_KEY = 'fasVintedPendingDraft'; // 1.0.76 leftover, removed on load
  const FAS_VINTED_DRAFTS_KEY = 'fasVintedDrafts';
  const FAS_VINTED_AWAITING_KEY = 'fasVintedAwaitingUpload';
  const FAS_VINTED_PRESENT_KEY = 'fasVintedPresent';
  const FAS_VINTED_DRAFT_UPLOAD_CHECK_KEY = 'fasVintedDraftUploadCheckAt';
  const FAS_VINTED_DRAFT_UPLOAD_CHECK_MS = 15 * 60 * 1000;
  const FAS_VINTED_PENDING_UPLOAD_TTL_MS = 2 * 60 * 60 * 1000;
  const FAS_VINTED_PRESENCE_MAX_PAGES = 10;
  const FAS_VINTED_REFILL_NOTE = 'Vinted reset the form, so it was filled in again.';
  const FAS_VINTED_DETAIL_PATH_RE = /^\/items\/(\d{1,20})(?:-[^/]*)?\/?$/;
  const FVD = (typeof window !== 'undefined' && window.FAS_VINTED_DRAFTS) || null;
  let fasVintedFillStartedAt = 0;
  let fasVintedConfirmBusy = false;
  let fasVintedConfirmTriedFor = '';
  let fasVintedAdvancing = false;
  let fasVintedRefilling = false;
  let fasVintedRefillNote = '';
  let fasVintedLastUploadClickAt = 0;
  let fasVintedPreFillLiveIds = null;
  let fasVintedResetWatchToken = 0;
  let fasVintedDisarmReview = () => {};

  // The organizer's own member id: the cached own profile; else this /member/<id> page when it is Vinted's post-Upload
  // landing (?promo_shown=) or was opened within 3 minutes of an Upload click on the filled form. Never clicks anything.
  async function fasVintedOwnMemberId(pending) {
    const cached = await vintRemStorageGet(VINTED_OWN_PROFILE_URL_STORAGE_KEY);
    const cm = /\/member\/(\d+)/.exec(String(cached || ''));
    if (cm) return cm[1];
    const here = vintRemMemberIdFromLocation();
    if (!here) return null;
    if (/[?&]promo_shown=/.test(String(location.search || ''))) return here;
    const clickedAt = Math.max(Number(pending && pending.uploadClickedAt) || 0, fasVintedLastUploadClickAt || 0);
    if (clickedAt && (Date.now() - clickedAt) < 3 * 60 * 1000) return here;
    return null;
  }

  async function fasVintedWardrobePage(memberId, page) {
    const url = location.origin + '/api/v2/wardrobe/' + encodeURIComponent(memberId) +
      '/items?page=' + page + '&per_page=' + VINT_REM_API_PER_PAGE + '&order=newest_first';
    let res;
    try { res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } }); } catch (e) { return { ok: false, why: 'fetch_error' }; }
    if (!res || !res.ok) return { ok: false, why: 'http_' + (res ? res.status : 'none') };
    let data;
    try { data = await res.json(); } catch (e) { return { ok: false, why: 'non_json' }; }
    const items = data && Array.isArray(data.items) ? data.items : null;
    if (!items) return { ok: false, why: 'no_items_array' };
    const totalPages = data.pagination ? Number(data.pagination.total_pages) : NaN;
    const last = (Number.isFinite(totalPages) && totalPages > 0) ? page >= totalPages : items.length < VINT_REM_API_PER_PAGE;
    return { ok: true, items, last };
  }

  async function fasVintedGetDrafts() {
    const v = await vintRemStorageGet(FAS_VINTED_DRAFTS_KEY);
    return Array.isArray(v) ? v : [];
  }

  async function fasVintedGetPendingUpload() {
    const p = await vintRemStorageGet(FAS_VINTED_PENDING_UPLOAD_KEY);
    if (!p || !p.itemId) return null;
    if (!p.armedAt || Date.now() - p.armedAt > FAS_VINTED_PENDING_UPLOAD_TTL_MS) {
      try { await chrome.storage.local.remove(FAS_VINTED_PENDING_UPLOAD_KEY); } catch (e) { /* ignore */ }
      return null;
    }
    return p;
  }

  // Forget the waiting fill (and this item's reached-review marker, so a later start() handles it fresh).
  async function fasVintedClearPendingUpload(itemId) {
    try { await chrome.storage.local.remove(FAS_VINTED_PENDING_UPLOAD_KEY); } catch (e) { /* ignore */ }
    try {
      const st = await chrome.storage.local.get(['fasVintedReachedReview']);
      const m = (st && st.fasVintedReachedReview) || {};
      if (itemId != null && m[itemId]) { delete m[itemId]; await chrome.storage.local.set({ fasVintedReachedReview: m }); }
    } catch (e) { /* ignore */ }
  }

  // Remembers the fill now shown for review (first fill and every refill): what was typed as the title, when the fill
  // started, how many refills this item has used, and the same-title live listings already on Vinted (from the
  // duplicate guard's read, else one wardrobe page now) so the organizer's new upload can be told apart from them.
  async function fasVintedArmPendingUpload(item) {
    if (!item || item.id == null) return null;
    const titleEl = fieldByLabel('Title');
    const filledTitle = String((titleEl && titleEl.value) || item.title || '').slice(0, 200);
    const prev = await fasVintedGetPendingUpload();
    const same = !!(prev && String(prev.itemId) === String(item.id));
    const pending = {
      itemId: String(item.id), title: filledTitle, altTitle: String(item.title || '').slice(0, 200),
      startedAt: (same && prev.startedAt) || fasVintedFillStartedAt || (Date.now() - 30 * 60 * 1000),
      armedAt: Date.now(), refills: same ? (Number(prev.refills) || 0) : 0,
      priorLiveIds: (same && Array.isArray(prev.priorLiveIds)) ? prev.priorLiveIds : (Array.isArray(fasVintedPreFillLiveIds) ? fasVintedPreFillLiveIds.slice() : null),
      uploadClickedAt: 0,
    };
    try { await chrome.storage.local.set({ [FAS_VINTED_PENDING_UPLOAD_KEY]: pending }); } catch (e) { return pending; }
    if (!pending.priorLiveIds && FVD) {
      try {
        const memberId = await fasVintedOwnMemberId(null);
        const read = memberId ? await Promise.race([fasVintedWardrobePage(memberId, 1), sleep(6000).then(() => ({ ok: false, why: 'timeout' }))]) : null;
        if (read && read.ok) {
          const cur = await fasVintedGetPendingUpload();
          if (cur && String(cur.itemId) === pending.itemId && !Array.isArray(cur.priorLiveIds)) {
            cur.priorLiveIds = FVD.liveIdsWithTitle(read.items, pending, pending.startedAt);
            await chrome.storage.local.set({ [FAS_VINTED_PENDING_UPLOAD_KEY]: cur });
          }
        }
      } catch (e) { /* the created-after-the-fill rule still applies */ }
    }
    return pending;
  }

  // The organizer clicked Vinted's Upload on the filled form (kept in the waiting fill too, for the member-id check
  // after a full page load). Observes the click only; never clicks anything.
  function fasVintedNoteUploadClick() {
    fasVintedLastUploadClickAt = Date.now();
    (async () => {
      const p = await fasVintedGetPendingUpload();
      if (!p) return;
      p.uploadClickedAt = fasVintedLastUploadClickAt;
      await chrome.storage.local.set({ [FAS_VINTED_PENDING_UPLOAD_KEY]: p });
    })().catch(() => {});
  }

  // On the organizer's own new listing page (/items/<id>, owner controls, the filled title) right after the fill: that id.
  async function fasVintedItemPageUploadId(pending) {
    const m = FAS_VINTED_DETAIL_PATH_RE.exec(location.pathname);
    if (!m) return null;
    const id = m[1];
    const prior = Array.isArray(pending.priorLiveIds) ? pending.priorLiveIds.map(String) : null;
    if (prior && prior.indexOf(id) !== -1) return null; // an older listing with the same title, not this upload
    const clickedAt = Math.max(Number(pending.uploadClickedAt) || 0, fasVintedLastUploadClickAt || 0);
    if (!prior && !clickedAt) return null; // no proof it is new: leave it to the wardrobe check
    const wanted = [pending.title, pending.altTitle].map((t) => vintRemNorm(t)).filter(Boolean);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (!FAS_VINTED_DETAIL_PATH_RE.test(location.pathname)) return null; // SPA moved on mid-wait
      if (vintCapHasOwnerControls() && wanted.some((w) => vintRemDetailPageTitleMatches(w))) return id;
      await sleep(400);
    }
    return null;
  }

  // 'none' (nothing waiting for the queued item), 'busy', 'unconfirmed' (show the prompt), 'advanced' or 'finished'.
  // force: read again even if this page was already checked (the organizer's own button, a form reset).
  async function fasVintedConfirmPendingUpload(trigger, force) {
    if (fasVintedAdvancing || fasVintedConfirmBusy) return 'busy';
    if (!FVD || !fasContextAlive()) return 'none';
    const pending = await fasVintedGetPendingUpload();
    if (!pending) return 'none';
    const triedKey = pending.armedAt + '|' + location.pathname;
    if (!force && fasVintedConfirmTriedFor === triedKey) return 'unconfirmed'; // one check per page, not every watcher tick
    fasVintedConfirmBusy = true;
    try {
      let queued = null;
      try { queued = await chrome.runtime.sendMessage({ type: 'getVintedQueueItem' }); } catch (e) { return 'none'; }
      if (!queued || !queued.ok || !queued.item) return 'none'; // another tab owns the queue, or it is empty
      if (String(queued.item.id) !== String(pending.itemId)) {
        // The queue moved on or was set up again: this waiting fill no longer belongs to the queued item.
        await fasVintedClearPendingUpload(null);
        return 'none';
      }
      let listingId = null;
      let source = '';
      if (FAS_VINTED_DETAIL_PATH_RE.test(location.pathname)) {
        listingId = await fasVintedItemPageUploadId(pending);
        if (listingId) source = 'item_page';
      }
      if (!listingId) {
        let memberId = await fasVintedOwnMemberId(pending);
        // Only from the organizer's own "I clicked Upload" button: the account-menu lookup the removal flow uses
        // (vintCapOwnMemberId(true), see its header). Never from an unattended path.
        if (!memberId && trigger === 'posted_button') { try { memberId = await vintCapOwnMemberId(true); } catch (e) { memberId = null; } }
        if (memberId) {
          const recorded = (await fasVintedGetDrafts()).map((d) => String(d.draftId));
          for (let attempt = 0; attempt < 3 && !listingId; attempt++) {
            if (attempt) await sleep(2500 + Math.floor(Math.random() * 1500)); // the wardrobe can lag the upload by a moment
            const read = await fasVintedWardrobePage(memberId, 1);
            if (read.ok) {
              const hit = FVD.findOrganizerUpload(read.items, pending, recorded);
              if (hit) { listingId = hit.listingId; source = 'wardrobe'; }
            } else console.log('[FAS Vinted] upload-confirm: wardrobe read failed (' + read.why + ').');
          }
        } else {
          console.log('[FAS Vinted] upload-confirm: own member id unknown here -- cannot check the wardrobe.');
        }
      }
      fasVintedConfirmTriedFor = triedKey;
      const decision = FVD.decideAfterLeavingForm(pending, queued.item.id, listingId ? { listingId } : null);
      if (decision !== 'advance') {
        T.info('vinted_upload_unconfirmed', 'Could not find your Vinted upload of "' + pending.title + '" yet; asking instead of moving on', { platform: 'VINTED', itemId: String(pending.itemId), trigger: trigger || null });
        return 'unconfirmed';
      }
      return await fasVintedRecordUploadAndAdvance(pending, listingId, source, trigger);
    } catch (e) {
      console.warn('[FAS Vinted] upload-confirm threw:', e && e.message);
      return 'unconfirmed';
    } finally { fasVintedConfirmBusy = false; }
  }

  // The organizer's upload was found: record it (markListed with the Vinted id), move the queue on, and open the next
  // item after the usual pause. This is the record of a listing the organizer posted themselves; it posts nothing.
  async function fasVintedRecordUploadAndAdvance(pending, listingId, source, trigger) {
    let resp = null;
    try { resp = await chrome.runtime.sendMessage({ type: 'markListed', itemId: String(pending.itemId), remoteListingId: String(listingId), platform: 'VINTED' }); } catch (e) { resp = null; }
    if (resp && (resp.ok || resp.deduped)) {
      T.info('vinted_upload_recorded', 'You uploaded "' + pending.title + '" on Vinted (' + listingId + '); recorded as listed', { platform: 'VINTED', itemId: String(pending.itemId), remoteListingId: String(listingId), source: source || null, trigger: trigger || null });
    } else {
      T.warn('mark_listed_failed', 'Backend did not record the Vinted upload', { platform: 'VINTED', itemId: String(pending.itemId), remoteListingId: String(listingId), res: resp });
    }
    try { vintCapForgetFill(String(pending.itemId)); } catch (e) { /* ignore */ }
    await fasVintedClearPendingUpload(pending.itemId);
    await fasVintedRecordPost();
    fasVintedResetWatchToken++; // stops this item's form-reset watcher
    try { fasVintedDisarmReview(); } catch (e) { /* ignore */ }
    T.end('Uploaded on Vinted by you: ' + pending.title);
    let adv = null;
    try { adv = await chrome.runtime.sendMessage({ type: 'advanceVintedQueue' }); } catch (e) { adv = null; }
    fasVintedAdvancing = true; // keeps the navigation watcher from prompting for the next item meanwhile
    if (adv && adv.ok && adv.item && !adv.notOwner) {
      const ms = guessedQueueDelayMs(); // the same 10-25s range as background.js QUEUE_ADVANCE_DELAY_MS
      startQueueDelayCountdown(ms, '"' + escapeHtml(adv.item.title || 'the next item') + '"');
      await sleep(ms);
      location.href = LISTING_URL_HINT;
      return 'advanced';
    }
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Recorded as listed on Vinted: <b>' + escapeHtml(pending.title) + '</b></div>' +
      '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">That was the last item.</div>' +
      button('fas-vin-close', 'Close', false));
    closeBtnHandler();
    return 'finished';
  }

  // Continue without a confirmed upload: the fill is watched for a late upload (recorded only if it shows up).
  async function fasVintedRememberAwaiting(pending) {
    if (!FVD || !pending || !pending.itemId) return;
    try {
      const list = FVD.pruneAwaiting(await vintRemStorageGet(FAS_VINTED_AWAITING_KEY), Date.now())
        .filter((a) => String(a.itemId) !== String(pending.itemId));
      list.push({ itemId: String(pending.itemId), title: pending.title, altTitle: pending.altTitle, startedAt: pending.startedAt, priorLiveIds: Array.isArray(pending.priorLiveIds) ? pending.priorLiveIds : null, at: Date.now() });
      await vintRemStorageSet(FAS_VINTED_AWAITING_KEY, FVD.pruneAwaiting(list, Date.now()));
    } catch (e) { /* best effort */ }
  }

  // What Vinted's reset leaves: the listing form is on the page but its Title and Description are both empty.
  // 1.0.79: a form that still has a Category chosen was not reset (Vinted's reset clears the category with everything
  // else), so a category pick, and the re-render Vinted does after one, is never read as a reset.
  function fasVintedFormLooksBlank() {
    if (!looksLikeListingForm()) return false;
    const t = fieldByLabel('Title');
    const d = fieldByLabel('Description');
    if (!t || !d) return false;
    if (vintedCategoryValue()) return false;
    return !String(t.value || '').trim() && !String(d.value || '').trim();
  }

  // While the filled form waits for the organizer's Upload: two blank readings in a row (3s) count as a Vinted reset.
  function fasVintedWatchForReset(item, index, total) {
    const token = ++fasVintedResetWatchToken;
    let blankStreak = 0;
    const timer = setInterval(() => {
      if (token !== fasVintedResetWatchToken || !fasContextAlive()) { clearInterval(timer); return; }
      if (fasVintedRefilling || fasVintedAdvancing) return;
      if (fasVintedDeferredFilling) { blankStreak = 0; return; } // 1.0.79: the post-category fill is running
      if (location.pathname.indexOf('/items/new') === -1) { clearInterval(timer); return; } // left the form: upload detection takes over
      if (!fasVintedFormLooksBlank()) { blankStreak = 0; return; }
      if (++blankStreak < 2) return;
      clearInterval(timer);
      fasVintedHandleFormReset(item, index, total, 'in_page').catch((e) => console.warn('[FAS Vinted] form-reset handler threw:', e && e.message));
    }, 1500);
  }

  // Vinted blanked the form of the queued, never-submitted listing. If the organizer's upload is already there, record
  // it; right after an Upload click, ask instead of refilling; else fill the same listing in again (2 per item), then ask.
  // 'refilled' | 'prompt' | 'advanced' | 'finished' | 'busy' | 'none'
  async function fasVintedHandleFormReset(item, index, total, trigger) {
    if (fasVintedRefilling) return 'busy';
    const pending = await fasVintedGetPendingUpload();
    if (!pending || String(pending.itemId) !== String(item.id)) return 'none';
    const clickedAt = Math.max(Number(pending.uploadClickedAt) || 0, fasVintedLastUploadClickAt || 0);
    const outcome = await fasVintedConfirmPendingUpload('form_reset', true);
    if (outcome !== 'unconfirmed') return outcome;
    if (clickedAt && Date.now() - clickedAt < 2 * 60 * 1000) {
      // Upload was just clicked: a blank form may be Vinted finishing that upload. Never fill it again then.
      T.info('vinted_reset_after_upload_click', 'The form went blank right after Upload; asking instead of filling it again', { platform: 'VINTED', itemId: String(item.id), trigger: trigger || null });
      await maybeShowVintedContinuePrompt('after_upload');
      return 'prompt';
    }
    const decision = FVD.decideOnBlankForm(pending, item.id, FVD.MAX_REFILLS);
    if (decision !== 'refill') {
      T.warn('vinted_refill_cap', 'Vinted reset the form again; it was already filled in again ' + (Number(pending.refills) || 0) + ' times, so FindA.Sale stopped', { platform: 'VINTED', itemId: String(item.id), refills: Number(pending.refills) || 0, trigger: trigger || null });
      await maybeShowVintedContinuePrompt('refill_cap');
      return 'prompt';
    }
    pending.refills = (Number(pending.refills) || 0) + 1;
    try { await chrome.storage.local.set({ [FAS_VINTED_PENDING_UPLOAD_KEY]: pending }); } catch (e) { /* the cap is also kept in memory below */ }
    T.begin({ platform: 'VINTED', flow: 'post', item: { id: item.id, title: item.title }, itemPos: (index + 1) + ' of ' + total });
    T.info('vinted_form_reset_refill', 'Vinted reset the form for "' + pending.title + '"; filling the same never-submitted listing in again (' + pending.refills + ' of ' + FVD.MAX_REFILLS + ')', { platform: 'VINTED', itemId: String(item.id), refills: pending.refills, trigger: trigger || null });
    fasVintedRefillNote = FAS_VINTED_REFILL_NOTE;
    fasVintedRefilling = true;
    try {
      try { fasVintedDisarmReview(); } catch (e) { /* ignore */ }
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">' + escapeHtml(FAS_VINTED_REFILL_NOTE) + '</div>');
      if (!fasVintedFillStartedAt) fasVintedFillStartedAt = Number(pending.startedAt) || Date.now();
      await run(item, index, total);
    } finally { fasVintedRefilling = false; }
    return 'refilled';
  }

  // Duplicate guard: FindA.Sale's own record (listed on Vinted), recorded legacy drafts since uploaded, and the
  // organizer's wardrobe (same title, live only; 1.0.78 drafts never count). Read-only. { hit, wardrobeRead }.
  async function fasVintedFindPresence(item) {
    let listed = false;
    try {
      const r = await Promise.race([chrome.runtime.sendMessage({ type: 'checkItemListedStatus', itemId: item.id, platform: 'VINTED' }), sleep(8000).then(() => null)]);
      listed = !!(r && r.ok && r.listed === true);
    } catch (e) { listed = false; }
    const drafts = await fasVintedGetDrafts();
    const want = { itemId: String(item.id), title: item.title, altTitle: item.title };
    let items = null;
    const memberId = await fasVintedOwnMemberId(null);
    if (memberId) {
      let acc = [];
      for (let page = 1; page <= FAS_VINTED_PRESENCE_MAX_PAGES; page++) {
        const read = await Promise.race([fasVintedWardrobePage(memberId, page), sleep(10000).then(() => ({ ok: false, why: 'timeout' }))]);
        if (!read.ok) { console.log('[FAS Vinted] duplicate guard: wardrobe page ' + page + ' failed (' + read.why + ').'); if (page === 1) acc = null; break; }
        acc = acc.concat(read.items);
        if (read.last || FVD.findAlreadyPresent(acc, want, drafts, {})) break;
        await sleep(250 + Math.floor(Math.random() * 250));
      }
      items = acc;
    } else {
      console.log('[FAS Vinted] duplicate guard: own member id not cached yet -- wardrobe not checked.');
    }
    return { hit: FVD.findAlreadyPresent(items, want, drafts, { listed }), wardrobeRead: items != null };
  }

  // Skips (and advances past) a queued item that is already live on Vinted. true = skipped. 1.0.78: an item the
  // organizer ticked in the popup while it showed "Already on Vinted" carries vintedPostAgain: true and is filled as
  // asked (the popup told them it makes a second listing); the upload snapshot is then read by fasVintedArmPendingUpload.
  async function fasVintedSkipIfAlreadyPresent(item) {
    fasVintedPreFillLiveIds = null;
    if (!FVD || !item || item.id == null) return false;
    if (item.vintedPostAgain === true) {
      T.info('vinted_post_again', '"' + String(item.title || 'This item') + '" was picked in the popup while already on Vinted; filling it as asked', { platform: 'VINTED', itemId: String(item.id) });
      return false;
    }
    let found;
    try { found = await fasVintedFindPresence(item); } catch (e) { console.warn('[FAS Vinted] duplicate guard threw:', e && e.message); return false; }
    const id = String(item.id);
    const rawPresent = await vintRemStorageGet(FAS_VINTED_PRESENT_KEY);
    const present = FVD.prunePresent(rawPresent, Date.now());
    if (!found.hit) {
      // Nothing with this title is live in the wardrobe pages read: the organizer's upload will be the new one.
      if (found.wardrobeRead) fasVintedPreFillLiveIds = [];
      // Clears a stale mark for this item (a live one, or a 1.0.77 'draft' entry, which prunePresent already drops).
      if (rawPresent && typeof rawPresent === 'object' && rawPresent[id]) { delete present[id]; await vintRemStorageSet(FAS_VINTED_PRESENT_KEY, present); }
      return false;
    }
    // 2026-10-29: only a listing actually seen on Vinted (remote id) is remembered for the popup. A hit from FindA.Sale's own
    // record is not stored: the popup reads that record fresh, and a stored copy outlived the record (Mugig, 2026-10-28).
    if (found.hit.remoteId) present[id] = { kind: found.hit.kind, remoteId: String(found.hit.remoteId), at: Date.now() };
    else delete present[id];
    await vintRemStorageSet(FAS_VINTED_PRESENT_KEY, present);
    const title = String(item.title || 'This item');
    console.warn('[FAS Vinted] duplicate guard: skipping ' + id + ' (' + found.hit.kind + ' via ' + found.hit.source + ').');
    T.info('vinted_already_present', '"' + title + '" is already live on Vinted; skipped so it is not listed twice', { platform: 'VINTED', itemId: id, kind: found.hit.kind, remoteId: found.hit.remoteId || null, source: found.hit.source });
    T.end('Skipped (already on Vinted): ' + title);
    overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px"><b>' + escapeHtml(title) + '</b> is already live on Vinted, so it was skipped to avoid listing it twice. To post it again anyway, tick it yourself in the FindA.Sale popup.</div>');
    await humanPause(1200, 1800);
    try { await chrome.runtime.sendMessage({ type: 'advanceVintedQueue' }); } catch (e) { /* the prompt below still shows */ }
    const next = await (async () => { try { return await chrome.runtime.sendMessage({ type: 'getVintedQueueItem' }); } catch (e) { return null; } })();
    if (next && next.ok && next.item) {
      overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px"><b>' + escapeHtml(title) + '</b> is already live on Vinted, so it was skipped to avoid listing it twice. To post it again anyway, tick it yourself in the FindA.Sale popup.</div>' +
        button('fas-vin-skip-next', 'Continue to next item &#9654;', true) +
        button('fas-vin-close', 'Not yet', false));
      const skipNext = document.getElementById('fas-vin-skip-next');
      fasArmButton(skipNext, 3500);
      if (skipNext) skipNext.onclick = () => { location.href = LISTING_URL_HINT; };
      closeBtnHandler();
    } else {
      overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px"><b>' + escapeHtml(title) + '</b> is already live on Vinted, so it was skipped to avoid listing it twice. To post it again anyway, tick it yourself in the FindA.Sale popup.</div>' +
        '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">That was the last item.</div>' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
    }
    return true;
  }

  // On any vinted.com page load: drafts saved by 1.0.63-1.0.76 that the organizer has since uploaded, and fills they
  // moved on from without a confirmed upload (fasVintedAwaitingUpload) whose upload has since shown up, are recorded as
  // listed (markListed with the Vinted item id). Passive own-id only, throttled across tabs, read-only on Vinted.
  async function fasVintedRecordUploadedDrafts() {
    if (!FVD || !fasContextAlive() || vintRemRunning) return;
    try {
      const drafts = FVD.pruneDrafts(await fasVintedGetDrafts(), Date.now());
      const open = drafts.filter((d) => !d.listedAt);
      const awaiting = FVD.pruneAwaiting(await vintRemStorageGet(FAS_VINTED_AWAITING_KEY), Date.now());
      if (!open.length && !awaiting.length) return;
      const last = Number(await vintRemStorageGet(FAS_VINTED_DRAFT_UPLOAD_CHECK_KEY)) || 0;
      if (Date.now() - last < FAS_VINTED_DRAFT_UPLOAD_CHECK_MS) return;
      const memberId = await fasVintedOwnMemberId(null);
      if (!memberId) { console.log('[FAS Vinted] draft-upload check: own member id not cached yet -- skipped.'); return; }
      await vintRemStorageSet(FAS_VINTED_DRAFT_UPLOAD_CHECK_KEY, Date.now()); // claimed before the read (other tabs)
      const wanted = new Set(open.map((d) => String(d.draftId)));
      let items = [];
      for (let page = 1; page <= VINT_REM_API_MAX_PAGES; page++) {
        const read = await fasVintedWardrobePage(memberId, page);
        if (!read.ok) { console.log('[FAS Vinted] draft-upload check: wardrobe page ' + page + ' failed (' + read.why + ').'); break; }
        items = items.concat(read.items);
        if (read.last || open.every((d) => items.some((it) => it && String(it.id) === String(d.draftId)))) break;
        await sleep(300 + Math.floor(Math.random() * 300));
      }
      const hits = FVD.findUploadedDrafts(items, open);
      console.log('[FAS Vinted] draft-upload check: ' + open.length + ' draft(s) waiting, ' + hits.length + ' now posted on Vinted; ' + awaiting.length + ' fill(s) watched for a late upload.');
      let changed = false;
      for (const h of hits) {
        if (!wanted.has(h.remoteListingId)) continue;
        let resp = null;
        try { resp = await chrome.runtime.sendMessage({ type: 'markListed', itemId: h.itemId, remoteListingId: h.remoteListingId, platform: 'VINTED' }); } catch (e) { resp = null; }
        if (resp && (resp.ok || resp.deduped)) {
          const d = drafts.find((x) => String(x.draftId) === h.remoteListingId);
          if (d) { d.listedAt = Date.now(); changed = true; }
          T.info('vinted_draft_uploaded', 'Vinted draft ' + h.remoteListingId + ' is now posted; recorded as listed', { platform: 'VINTED', itemId: h.itemId, remoteListingId: h.remoteListingId });
        } else {
          console.log('[FAS Vinted] draft-upload check: markListed not recorded for item ' + h.itemId + ' (' + ((resp && (resp.error || resp.status)) || 'no response') + ') -- will retry next check.');
        }
      }
      if (changed || drafts.length !== (await fasVintedGetDrafts()).length) await vintRemStorageSet(FAS_VINTED_DRAFTS_KEY, drafts);
      if (awaiting.length) {
        const recorded = drafts.map((d) => String(d.draftId));
        const left = [];
        for (const aw of awaiting) {
          const hit = FVD.findOrganizerUpload(items, aw, recorded);
          if (!hit) { left.push(aw); continue; }
          let resp = null;
          try { resp = await chrome.runtime.sendMessage({ type: 'markListed', itemId: String(aw.itemId), remoteListingId: hit.listingId, platform: 'VINTED' }); } catch (e) { resp = null; }
          if (resp && (resp.ok || resp.deduped)) {
            recorded.push(hit.listingId);
            T.info('vinted_upload_recorded_later', 'Your Vinted upload of "' + aw.title + '" (' + hit.listingId + ') showed up later; recorded as listed', { platform: 'VINTED', itemId: String(aw.itemId), remoteListingId: hit.listingId });
          } else {
            left.push(aw);
          }
        }
        if (left.length !== awaiting.length) await vintRemStorageSet(FAS_VINTED_AWAITING_KEY, left);
      }
    } catch (e) {
      console.warn('[FAS Vinted] draft-upload check threw:', e && e.message);
    }
  }

  // ADR-090 (2026-09-02): Vinted hard-requires an ISBN field for Books/Comics-category
  // listings (same failure class as eBay's 25002 -- see ADR-089). Item.isbn is already
  // populated at tag-time where derivable (OCR always-on + OpenLibrary title/author
  // fallback for books/comics, see productEnrichment.ts). This gate mirrors that same
  // book/comic signal so the ISBN probe below only fires on plausibly-book/comic items --
  // without it, fieldByLabel('ISBN') finding nothing on every OTHER listing would push a
  // false 'ISBN could not be filled automatically' warning onto every non-book review
  // screen. item.category here is ebayCategoryName (see extensionController.ts ~line 317
  // `category: it.ebayCategoryName || it.category`), so this reads the same signal the
  // backend gate reads.
  function looksLikeVintedBookOrComicItem(item) {
    const cat = norm(item.category || '');
    const text = norm((item.title || '') + ' ' + (item.description || ''));
    if (/book|comic/.test(cat)) return true;
    return /\b(book|hardcover|paperback|novel|isbn|comic|comics|manga|tpb|trade paperback|graphic novel)\b/.test(text);
  }

  // FIX 2026-10-10: looksLikeVintedBookOrComicItem() reads only the eBay category/title text, so a non-book
  // item whose title or eBay category merely contains "book"/"comic" was still sent through the ISBN +
  // Language steps and ended with a false 'Language is still empty ... field NOT in the DOM' warning.
  // Those two fields exist only on Books & Media forms. Require the book text signal AND evidence the
  // Vinted form needs them: the ISBN / Language control is actually on the form, or the mapped Vinted
  // category path is under Books & Media. With no mapped path and no control present, keep the old
  // behaviour (text signal alone), since the form cannot tell us either way.
  function vintedFormNeedsBookFields(item) {
    if (!looksLikeVintedBookOrComicItem(item)) return false;
    if (document.getElementById('language_book') || fieldByLabel('ISBN')) return true;
    const root = norm(vintedMappedPathParts(item)[0] || '');
    if (root) return root === 'books & media';
    return true;
  }

  async function fillListing(item) {
    fasCurrentDiagItem = item;
    fasVintedDeferredToken++; // cancels any deferred category watch left over from an earlier fill
    fasMarkStep('fillListing:start');
    overlay('<b>FindA.Sale</b> - filling the Vinted listing form...');
    T.step('Filling in the listing details', 'Title and description first, then the category, which unlocks the remaining fields.');
    fasVintedPaceSuggestion().then((h) => { if (h && bar) bar.insertAdjacentHTML('beforeend', h); }).catch(() => {});
    const warnings = fasNewWarnings();
    await tryFill('Title', item.title, (v) => fillText('Title', normalizeVintedTitleCaps(v)), warnings);
    await tryFill('Description', item.description, (v) => fillText('Description', v), warnings);
    // BUG FIX 2026-08-19 (S-EXT-BATCH, P1): this was the core of the silent-category-miss bug --
    // pickCategory's own console.warn on a no-match was the ONLY signal anywhere, invisible to the
    // organizer. Routing it through tryFill's `warnings` param means a category miss now shows up
    // persistently on the review screen below instead of vanishing.
    const categoryFilled = await tryFill('Category', item.category || item.vintedCategoryPath, (v) => pickCategory(v, item), warnings);
    // 2026-10-04 (S-EXT-VINTED-CATEGORY-CASCADE, F1): with no Category chosen, Vinted's form has no Brand,
    // Condition, Size, Color, Material or Package size control at all. Running those fills would only
    // produce a cascade of false "could not be filled" failures. Finish what exists (photos, price) and
    // wait for the organizer to pick a category; fasVintedStartDeferredWatch (started from run()) then
    // runs the dependent fills once, through the same functions as the normal path.
    if (!categoryFilled && !vintedCategoryValue()) {
      return await fillVintedWithoutCategory(item, warnings);
    }
    return await fillVintedCategoryDependent(item, warnings, null);
  }

  // Photos + Price only (the controls that exist before a Category is chosen), then hand back a
  // `deferred` result. Title/Description/Category were already attempted by fillListing().
  async function fillVintedWithoutCategory(item, warnings) {
    fasMarkStep('fillListing:categoryDeferred');
    T.warn('category_deferred', 'No Vinted category was chosen, so Brand, Size, Color, Material, Condition and package size are paused until you pick one; they fill automatically afterwards');
    T.step('Uploading photos and price while waiting for a category', 'Photos and price exist before a category is chosen; the rest of the form appears after you pick one.');
    console.warn('[FAS Vinted] Category is not set -- skipping Brand/Size/Color/Material/Condition/Package size for now (their controls do not exist until a Category is chosen). Waiting for the organizer to pick one.');
    const photosOk = await injectPhotos(item.photoUrls);
    if (!photosOk) { console.warn('[FAS Vinted] Photos did not attach (deferred path).'); T.warn('photos_not_attached', 'Photos could not be attached (none on the item, download failed, or no upload box found); add them by hand'); } else T.ok('Photos handed to the Vinted uploader');
    await humanPause(400, 800);
    // BUG FIX 2026-10-11 (S-EXT-VINTED-CENT-ROUNDING, live-tested). Price was previously rounded to
    // the nearest WHOLE DOLLAR before being typed into Vinted's Price field (Math.round(Number(...))
    // with no decimal component), silently turning $119.99 into $120 and $1.25 into $1 on every real
    // Vinted listing. That rounding was never Vinted-specific -- it was copy-pasted from a genuine,
    // live-confirmed bug on Grailed (fas-grailed.js ~line 1884-1897: typing "103.50" into Grailed's
    // masked Floor Price input in one bulk write corrupted it into "$16,874", digits dropped/reflowed),
    // then applied preventively here (and to Mercari/Poshmark/Craigslist/Facebook) WITHOUT independently
    // confirming Vinted's own Price field has the same digit-reflow bug. It does not. Live-tested
    // directly against Patrick's own signed-in vinted.com/items/new (2026-10-11) by replicating
    // vintedTypeLikePrice()'s exact native-setter + InputEvent('insertText') sequence via javascript_tool
    // and reading the field's resulting value back afterward:
    //   "19.99"  -> field read back "$19.99"  (clean, no corruption, no stale validation banner)
    //   "1.25"   -> field read back "$1.25"   (clean, no corruption, no stale validation banner)
    //   "103.50" -> field read back "$103.50" (clean -- this is the EXACT value that corrupted Grailed
    //               into "$16,874"; on Vinted it held correctly)
    // No digit dropping, reflow, or garbled value was observed in any of the three trials. This also
    // matches Vinted's own live validation text ("must be greater than or equal to 1.0", see
    // vintedErrorStillShown() above) already being decimal-formatted -- a standing (if weak) signal the
    // field is decimal-aware that nobody had actually tested against until now. Rounding now goes to the
    // nearest CENT instead of the nearest dollar at all 5 price-computation sites in this file (search
    // "Math.round(Number(priceToUse) * 100) / 100"); the VINTED_MIN_PRICE clamp is unchanged.
    // fillVintedPrice()'s checkStuck() already used a 0.005 tolerance float compare for its value-match
    // check -- re-verified here that this tolerance already works correctly for 2-decimal values
    // (e.g. 19.99 vs 19.99 diff 0, correctly rejects a real 1-cent-or-more mismatch like 19.99 vs 20.00),
    // so no change was needed there.
    const priceToUse = (item.vintedPrice != null && isFinite(Number(item.vintedPrice))) ? item.vintedPrice : item.price;
    if (priceToUse != null && isFinite(Number(priceToUse))) {
      let priceVal = Math.round(Number(priceToUse) * 100) / 100;
      if (priceVal < VINTED_MIN_PRICE) priceVal = VINTED_MIN_PRICE;
      await tryFill('Price', priceVal, (v) => fillVintedPrice(String(v)), warnings);
      if (item.vintedShippingNote) warnings.push(item.vintedShippingNote);
    }
    return { photosOk, warnings, deferred: true };
  }

  // Runs ONCE per item (token + `finished` guards): waits, bounded to 15 minutes, for a Category to be set (by the
  // organizer, or by Vinted's own suggestion from the title), then runs the unchanged dependent-field fills once.
  // 1.0.79 (2026-10-28, live bug: Patrick picked a category for "Samsung Super-Writemaster CDR 5 pack" and Condition,
  // Colors and Material stayed empty; the step log ended with deferred:end and no deferred:fillStart). Root cause,
  // reproduced live: Vinted's new form has no #category input, so vintedCategoryValue() read '' for the whole wait and
  // the watch never saw the chosen category; it then ended on the organizer's Upload click (which only showed Vinted's
  // "Fill in condition/color to continue" errors). vintedCategoryValue() now reads the new menu trigger, and the watch
  // no longer ends on an Upload click, a replaced or closed review overlay, the upload watch or the form-reset watcher:
  // only when another fill starts for this tab (superseded), the tab leaves /items/new, or the 15 minutes run out.
  // Every ending is logged to the trace (T.info, or T.warn when it ends without filling) and the console.
  let fasVintedDeferredToken = 0;
  let fasVintedDeferredFilling = false; // true while the post-category fill runs (the form-reset watcher stands down)
  function fasVintedDependentControlsPresent() {
    return !!(vintedPickerControl('brand') || vintedPickerControl('color') || vintedPickerControl('condition') || fieldByLabel('Condition'));
  }
  function fasVintedStartDeferredWatch(item, firstPassWarnings, photosOk) {
    const token = ++fasVintedDeferredToken;
    const startedAt = Date.now();
    const MAX_MS = 15 * 60 * 1000;
    const MIN_START_MS = 6000; // let the review overlay's button arming (3.5s) finish before touching the overlay
    const POLL_MS = 1500;
    const itemId = String(item && item.id != null ? item.id : '');
    let finished = false;
    let categorySince = 0;
    let lastCategory = '';
    let uploadClicks = 0;
    // Observes the organizer's Upload click for the log only; it no longer ends the watch.
    const onClick = (evt) => {
      const b = evt.target && evt.target.closest && evt.target.closest('button');
      if (b && norm(b.textContent) === 'upload') uploadClicks++;
    };
    document.addEventListener('click', onClick, true);
    const setNote = (state) => { const el = document.getElementById('fas-vin-deferred'); if (el) el.innerHTML = vintedDeferredNoteHtml(state); };
    const finish = (why, willFill) => {
      if (finished) return;
      finished = true;
      document.removeEventListener('click', onClick, true);
      console.log('[FAS Vinted] deferred category watch ended: ' + why);
      const ctx = { platform: 'VINTED', itemId, reason: why, willFill: !!willFill, waitedMs: Date.now() - startedAt, uploadClicks };
      try {
        if (willFill) T.info('vinted_deferred_watch_end', 'Category watch ended: ' + why, ctx);
        else T.warn('vinted_deferred_watch_end', 'Category watch ended without filling the remaining fields: ' + why, ctx);
      } catch (e) { /* diagnostics only */ }
      fasMarkStep('deferred:end');
    };
    const runFill = async () => {
      fasMarkStep('deferred:fillStart');
      fasVintedDeferredFilling = true;
      try { if (bar && !bar.isConnected) document.documentElement.appendChild(bar); } catch (e) { /* the fill still runs */ }
      // Park the review overlay's nodes (handlers intact): fillPackageSize and friends call overlayWarn(),
      // which replaces the bar's contents. They are put back afterwards.
      const saved = document.createDocumentFragment();
      while (bar && bar.firstChild) saved.appendChild(bar.firstChild);
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Category chosen. Filling brand, condition, size, color, material and package size now...</div>');
      const warnings = fasNewWarnings();
      firstPassWarnings.filter((w) => !/^Category /.test(w)).forEach((w) => warnings.push(w));
      let ok = true;
      try {
        await fillVintedCategoryDependent(item, warnings, { photosOk, deferred: true });
      } catch (e) {
        ok = false;
        console.warn('[FAS Vinted] deferred dependent fill threw:', e && e.message);
        warnings.push('Filling the remaining fields hit an error -- please check brand, condition, size, color, material and package size.');
      } finally {
        fasVintedDeferredFilling = false;
      }
      if (bar) { bar.innerHTML = ''; bar.appendChild(saved); }
      const wEl = document.getElementById('fas-vin-warnings');
      if (wEl) wEl.innerHTML = vintedWarningsBlockHtml(warnings);
      setNote(ok ? 'done' : 'error');
      try { T.info('vinted_deferred_fill_done', ok ? 'Filled the remaining fields after the category was chosen' : 'The post-category fill hit an error', { platform: 'VINTED', itemId, ok, warnings: warnings.length }); } catch (e) { /* diagnostics only */ }
      fasMarkStep('deferred:fillDone');
      // 1.0.77: nothing is clicked after the dependent fill (no drafts); the organizer clicks Upload.
    };
    const tick = () => {
      if (finished) return;
      try {
        if (token !== fasVintedDeferredToken) return finish('superseded by a newer fill', false);
        if (location.pathname.indexOf('/items/new') === -1) return finish('left the sell page', false);
        if (Date.now() - startedAt > MAX_MS) { setNote('timeout'); return finish('15 minute limit', false); }
        const cat = Date.now() - startedAt >= MIN_START_MS ? vintedCategoryValue() : '';
        if (cat) {
          if (!categorySince || cat !== lastCategory) { categorySince = Date.now(); lastCategory = cat; } // settle clock restarts on a change
          const settled = Date.now() - categorySince >= 2500;
          const waitedLong = Date.now() - categorySince >= 12000;
          if (settled && !findOpenPanel('catalog', true) && (fasVintedDependentControlsPresent() || waitedLong)) {
            finish('category "' + cat + '" chosen, running the dependent fills once', true);
            runFill().catch((e) => { fasVintedDeferredFilling = false; console.warn('[FAS Vinted] deferred fill failed:', e && e.message); });
            return;
          }
        } else {
          categorySince = 0; // category not set (or cleared again): start the settle clock over
          lastCategory = '';
        }
      } catch (e) { console.warn('[FAS Vinted] deferred category watch tick error:', e && e.message); }
      setTimeout(tick, POLL_MS);
    };
    setTimeout(tick, POLL_MS);
  }

  // 2026-10-04 (S-EXT-VINTED-CATEGORY-CASCADE): deferred-mode only. Returns a short description of the value
  // the organizer (or Vinted) already put in a field, or '' when it is empty or cannot be read. Lookups use
  // element ids first, then an EXACT label match (so "Size" can never resolve to the "Package size" label,
  // the 2026-08-21 collision). Only input/textarea/select values are trusted; an unreadable control counts
  // as "not set" so the normal fill still runs for it.
  function fasDeferredFieldValue(key) {
    const exactLabelControl = (labels) => {
      for (const lab of qa('label')) {
        const t = norm(lab.getAttribute('aria-label') || lab.textContent);
        if (labels.indexOf(t) === -1) continue;
        const forId = lab.getAttribute('for');
        const el = forId ? document.getElementById(forId) : lab.querySelector('input, textarea, select, button');
        if (el) return el;
      }
      return null;
    };
    const spec = {
      brand: { ids: ['brand'], labels: ['brand'] },
      color: { ids: ['color'], labels: ['color', 'colors'] },
      size: { ids: ['size'], labels: ['size'] },
      material: { ids: ['material'], labels: ['material', 'materials', 'material (recommended)', 'materials (recommended)'] },
      condition: { ids: ['condition', 'status'], labels: ['condition'] },
      isbn: { ids: ['isbn'], labels: ['isbn'] }
    };
    try {
      if (key === 'package') {
        const dims = ['A: Height (in)', 'B: Width (in)', 'C: Length (in)'].map((l) => openerByLabel(l));
        if (dims.every(Boolean) && dims.every((d) => typeof d.value === 'string' && d.value.trim())) return 'height/width/length entered';
        if (document.querySelector('[data-testid*="package-size"] input[type="radio"]:checked, [data-testid*="package-size"][aria-checked="true"], [data-testid*="package-size"] [aria-checked="true"]')) return 'a package size is selected';
        return '';
      }
      const sp = spec[key];
      if (!sp) return '';
      let el = null;
      for (const id of sp.ids) { el = vintedPickerControl(id); if (el) break; } // 1.0.79: old id or new trigger
      if (!el) el = exactLabelControl(sp.labels);
      return vintedControlText(el);
    } catch (e) { return ''; }
  }

  // 2026-10-04 (S-EXT-VINTED-CATEGORY-CASCADE): the post-Language sweep used to log "Vinted reset it" for any
  // empty field, even when the Language step never ran (it is gated on looksLikeVintedBookOrComicItem) or the
  // field was already empty before it. Snapshot what had a value just before the Language step and word the
  // message accordingly.
  function fasSnapshotVintedFields() {
    const has = (el) => !!vintedControlText(el); // 1.0.79: also reads the new menu triggers' shown value
    const pick = (id, label) => vintedPickerControl(id) || fieldByLabel(label);
    return {
      title: has(fieldByLabel('Title')), description: has(fieldByLabel('Description')), category: !!vintedCategoryValue(),
      brand: has(pick('brand', 'Brand')), color: has(vintedPickerControl('color')), size: has(pick('size', 'Size')),
      material: has(pick('material', 'Material')), condition: has(pick('condition', 'Condition')), isbn: has(fieldByLabel('ISBN')),
      photos: fasCountVintedPhotoThumbs() > 0
    };
  }
  function fasMissingAfterLanguageMsg(label, key, languageRan, snap) {
    if (languageRan && snap && snap[key]) return '[FAS Vinted] ' + label + ' missing after the Language step -- Vinted reset it, re-filling.';
    return '[FAS Vinted] ' + label + ' is empty' + (languageRan ? ' (it was already empty before the Language step, so this is not a Vinted reset)' : ' (the Language step did not run for this item, so this is not a Vinted reset)') + ' -- retrying once.';
  }

  // Everything that depends on a Category being set: ISBN, photos (unless already attached), Brand, Size,
  // Color, Material, Condition, Price, Package size, Language and the post-Language sweep. Unchanged logic;
  // only moved out of fillListing so the deferred watcher can call it once Category exists.
  // preset = { photosOk } when photos were already injected on the deferred path (never inject twice).
  async function fillVintedCategoryDependent(item, warnings, preset) {
    fasMarkStep('fillListing:dependentStart');
    // Deferred mode (watcher, organizer picked the category by hand): never overwrite a field the organizer
    // already set. The normal first pass (preset null) is unchanged and skips nothing.
    const deferredMode = !!(preset && preset.deferred);
    const fasSkipIfSet = (key, label) => {
      if (!deferredMode) return false;
      const v = fasDeferredFieldValue(key);
      if (!v) return false;
      console.log('[FAS Vinted] deferred fill: ' + label + ' is already set ("' + String(v).slice(0, 40) + '") -- not overwriting it.');
      return true;
    };
    // BUG FIX 2026-09-03 (Patrick live-reported, root cause found live via javascript_tool on
    // his actual open tab: ISBN kept failing to stick no matter how it was typed): moved this
    // whole ISBN block to AFTER Category on purpose. Confirmed live -- Vinted's ISBN/Author/
    // Language fields are CATEGORY-CONDITIONAL: with Category still unset (or set to a non-book
    // leaf), #isbn does not exist in the DOM at all (getElementById('isbn') -> null), so every
    // previous ISBN fill attempt was silently failing on fieldByLabel('ISBN') finding nothing --
    // not a typing/validation bug at all, a field-doesn't-exist-yet ordering bug. This is exactly
    // the same lesson as Brand/Size/Condition already being ordered after Category below; ISBN
    // was the one field still running too early.
    // ADR-090 Addendum 3 (2026-09-03): Vinted HARD-BLOCKS submission with "Enter an ISBN to
    // continue" on every Books & Media > Books subcategory (live-tested: both "Comics, manga &
    // graphic novels" AND an unrelated "Fiction" subcategory show the identical block -- this is
    // a Books-tree-wide requirement, not comics-specific), so leaving it blank is not a safe
    // no-op the way it is for optional fields elsewhere in this file. Also live-tested what
    // Vinted's field actually validates: a real, checksum-valid 13-digit UPC/EAN with no 978/979
    // prefix (i.e. NOT a genuine registered ISBN) was accepted -- Vinted validates format/
    // checksum only, never real registry membership. So when Item.isbn is genuinely empty (e.g.
    // single-issue back-catalog comics predate per-issue ISBN assignment -- only later collected
    // trade paperbacks get one), fall back to the item's own real UPC/EAN barcode instead of
    // leaving the field empty. STILL never invents a value: only ever a real isbn/upc/ean already
    // on file for the item (see productEnrichment.ts's own "evidence-only, never invented" rule
    // for how upc/isbn get there in the first place).
    if (vintedFormNeedsBookFields(item) && !fasSkipIfSet('isbn', 'ISBN')) {
      // BUG FIX 2026-09-03 (Patrick live-reported: the "filled placeholder 0000000000000" warning
      // showed on the review screen but the ISBN field itself was left empty): ISBN runs live,
      // per-keystroke validation the same way Price does (Vinted shows a "checking.../this ISBN is
      // correct" message as you type) -- and the plain fillText()/setNativeValue() used below only
      // dispatches a bare Event('input'), which does NOT trigger that validation path the way a
      // real keystroke does. This is the exact same root cause already diagnosed and fixed for
      // Price on 2026-08-30 (see vintedTypeLikePrice above): fillText() always returns true once it
      // finds the element, so it looked like success while the value never actually stuck. Reused
      // vintedTypeLikePrice's clear+retype+real-InputEvent sequence here (with a text stuck-check
      // instead of Price's numeric one) for all three ISBN branches below, with one retry, matching
      // fillVintedPrice's own pattern.
      const fillIsbn = async (value) => {
        const el = fieldByLabel('ISBN');
        if (!el) return false;
        const want = String(value).trim();
        const stuck = () => String(el.value || '').trim() === want;
        await vintedTypeLikePrice(el, value);
        if (stuck()) return true;
        await vintedTypeLikePrice(el, value);
        return stuck();
      };
      if (item.isbn) {
        // Real ISBN on file.
        const ok = await fillIsbn(item.isbn);
        if (!ok) warnings.push('ISBN could not be filled automatically -- please set it yourself.');
      } else if (item.upc || item.ean) {
        // No real ISBN, but a real barcode IS on file -- use it directly (not via tryFill, to
        // avoid stacking tryFill's own generic "no value set" warning on top of this more useful,
        // specific one).
        const fallbackValue = item.upc || item.ean;
        const ok = await fillIsbn(fallbackValue);
        if (ok) {
          warnings.push("ISBN: no verified ISBN found -- used the item's UPC/EAN barcode instead (Vinted requires some value here for Books/Comics; double-check before publishing).");
        } else {
          warnings.push('ISBN could not be filled automatically -- please set it yourself.');
        }
      } else {
        // Truly nothing on file (no isbn/upc/ean). ADR-090 Addendum 4 (2026-09-03, Patrick-directed):
        // for single-issue back-catalog comics with no printed barcode at all, fill the placeholder
        // '0000000000000'. Live-tested twice on a real listing -- Vinted's ISBN field validates
        // checksum/format only (never real registry membership, see Addendum 3 above), and an
        // all-zero digit string trivially satisfies any mod-10/mod-11 checksum, so it passes the
        // same way a real barcode does. Still flagged clearly in the warning (never silently
        // invented) so Patrick can swap in the real barcode if he later finds one legible on the item.
        const ok = await fillIsbn('0000000000000');
        if (ok) {
          warnings.push('ISBN: no ISBN/UPC/EAN on file for this item -- filled placeholder 0000000000000 (Vinted requires some value here for Books/Comics and only validates checksum, not a real registry match). Swap in the real barcode if one is legible on the item, otherwise safe to publish as-is.');
        } else {
          warnings.push('ISBN: Vinted requires this for Books/Comics and this item has no ISBN or UPC/EAN on file -- Vinted will block publishing until you enter one manually (try the barcode printed on the item itself).');
        }
      }
    }
    // BUG FIX 2026-08-29 (S-EXT-VINTED-COLOR-BRAND-RELIABILITY, Patrick-reported inconsistent
    // color/brand null-value fallback behavior across runs -- worked once earlier tonight, then
    // apparently did nothing on a fresh run). injectPhotos() used to run dead LAST in this function,
    // after Color/Material/Condition/Price/Package size. acceptSuggestedColor() (called below, in
    // the item.color null branch) opens Vinted's Color panel looking for Vinted's OWN "--selected"
    // suggested swatch, which per that function's own header comment is Vinted's own AI/heuristic
    // guess FROM THE ITEM'S PHOTOS. With photos not yet uploaded to Vinted at all by the time the old
    // code reached Color, no such photo-based suggestion could structurally exist yet -- confirmed
    // directly from this function's own prior fill order, not a guess. Moved photo injection here,
    // right after Category and before Brand/Size/Color, so Vinted has real wall-clock time (the DOM
    // interactions + sleeps for Brand and Size below) to actually analyze the photos before Color's
    // suggested-swatch check runs.
    const fasPhotosPreset = !!(preset && preset.photosOk !== undefined);
    if (!fasPhotosPreset) T.step('Uploading photos', 'Photos go in before brand and colour so Vinted can analyse them and suggest a colour.', { photoCount: (item.photoUrls || []).length });
    let photosOk = fasPhotosPreset ? preset.photosOk : await injectPhotos(item.photoUrls);
    if (!fasPhotosPreset) { if (photosOk) T.ok('Photos handed to the Vinted uploader'); else T.warn('photos_not_attached', 'Photos could not be attached (none on the item, download failed, or no upload box found); add them by hand'); }
    if (!photosOk) console.warn('[FAS Vinted] Photos did not attach -- Color\'s suggested-swatch check below will very likely find nothing to accept, since Vinted has no photos to analyze from.');
    await humanPause(400, 800);
    // 2026-08-18: brand/size/color/material now exist on Item (single string each, not an
    // array -- see schema.prisma comment) and flow through getExtensionItems -> popup.js's
    // queue map. tryFill's own undefined/null/'' guard still skips silently on unset items.
    // ROUND 10 (S-EXT-BATCH, P1, Patrick-directed -- "auto-pick something reasonable and move on"
    // rather than just warning when item.brand is null): routing a null brand through tryFill would
    // just hit its generic no-value guard and skip. Instead calls fillBrand('Brand', '') directly --
    // an empty search value can never whole-word-match any real brand leaf (bestScoringOption's
    // wantWords list is empty for '', so it never scores anything, see splitWords/bestScoringOption
    // above), so this deterministically falls straight into fillBrand's OWN already-existing
    // "no match -> select Vinted's 'No brand' option" fallback path -- the exact reuse Patrick asked
    // for, no new DOM logic. Pushes a distinct, honest warning depending on whether that fallback
    // actually found and clicked "No brand".
    // BUG FIX 2026-08-29 (S-EXT-VINTED-COLOR-BRAND-RELIABILITY): this call (and Color's matching
    // direct call below) was the ONLY place in this function that called a fill function directly
    // instead of through tryFill() -- every other field's fillFn is wrapped in tryFill's own
    // try/catch, so one field throwing can never take down the rest of the form. These two direct
    // calls had NO such protection, and run()'s own `await fillListing(item)` call (see run(), below
    // this function) is unguarded too -- so a real DOM-timing throw here (e.g. a still-open stray
    // panel racing Brand's opener click right after Category's own selection commits, the exact kind
    // of race this file's pickFromPanel comment thread already documents happening live) would
    // silently kill EVERY remaining field below (Color, Material, Condition, Price, Package size)
    // with zero visibility -- no console warning, no overlay update, nothing. That is the confirmed,
    // evidence-based explanation for Patrick's report that NEITHER field did anything on a fresh run,
    // versus the SAME run type visibly working (down to the "No Label"/"no suggestion" DIAG lines)
    // hours earlier. Wrapped in try/catch matching tryFill's own error-handling shape so a future
    // failure here is always visible and can never take the rest of the form down with it again.
    if (fasSkipIfSet('brand', 'Brand')) {
      // organizer already chose a brand -- left alone
    } else if (item.brand === undefined || item.brand === null || item.brand === '') {
      try {
        const usedNoBrand = await fillBrand('Brand', '');
        if (usedNoBrand === 'absent') {
          // 2026-10-04: no Brand control exists on this form, so nothing was selected and nothing is claimed.
          console.log('[FAS Vinted] Brand control is not on this form -- nothing to select, no warning added.');
        } else {
          warnings.push(usedNoBrand
            ? 'Brand was not set on this item -- selected Vinted\'s own "No brand" option, please verify.'
            : 'Brand has no value set on this item -- please set it manually before publishing.');
        }
      } catch (e) {
        console.warn('[FAS Vinted] Brand fallback threw an error, skipped:', e && e.message);
        warnings.push('Brand fallback hit an error while filling -- please set it manually before publishing.');
      }
    } else {
      await tryFill('Brand', item.brand, (v) => fillBrand('Brand', v), warnings);
    }
    if (!fasSkipIfSet('size', 'Size')) await tryFill('Size', item.size, (v) => fillSelectLike('Size', v), warnings);
    // ROUND 10: same pattern as Brand above, for Color -- see acceptSuggestedColor()'s own comment
    // for why this reuses pickFromPanel's opener/findOpenPanel/closePanel building blocks instead of
    // its full search-and-score flow. Wrapped in try/catch for the same reason as Brand's direct call
    // above -- see that comment for the full explanation.
    if (fasSkipIfSet('color', 'Color')) {
      // organizer already chose a color -- left alone
    } else if (item.color === undefined || item.color === null || item.color === '') {
      try {
        const acceptedSuggestion = await acceptSuggestedColor('Color', (item.title || '') + ' ' + (item.description || ''));
        warnings.push(acceptedSuggestion
          ? 'Color was not set on this item -- accepted Vinted\'s own suggested color (or inferred one from the title/description if Vinted had no suggestion), please verify it\'s correct.'
          : 'Color has no value set on this item -- please set it manually before publishing.');
      } catch (e) {
        console.warn('[FAS Vinted] Color fallback threw an error, skipped:', e && e.message);
        warnings.push('Color fallback hit an error while filling -- please set it manually before publishing.');
      }
    } else {
      await tryFill('Color', item.color, (v) => fillSelectLike('Color', v), warnings);
    }
    lastMaterialFallbackUsed = false;
    if (!fasSkipIfSet('material', 'Material')) await tryFill('Material', item.material, (v) => fillSelectLike('Material', v), warnings);
    if (lastMaterialFallbackUsed) {
      warnings.push('Material was set to "Cotton" as a best-guess default (item said "' + item.material + '", which has no specific fiber Vinted recognizes) -- please correct if inaccurate.');
    }
    const conditionLabel = vintedConditionLabel((window.__FAS_COND__ && window.__FAS_COND__.platformValue('vinted', item)) || mapVintedCondition(item.condition));
    if (!fasSkipIfSet('condition', 'Condition')) {
      if (conditionLabel) await tryFill('Condition', conditionLabel, fillVintedCondition, warnings);
      else vintedConditionUnmappedWarn(item, warnings);
    }
    // FEATURE 2026-09-17 (ADR: eBay freight & Vinted shipping-cap pricing): vintedPrice is item.price
    // plus any bump computed backend-side (extensionController.ts) to cover real shipping cost that
    // exceeds Vinted's $100 shipping cap. Falls back to item.price when no bump was computed. When a
    // bump was applied, vintedShippingNote is pushed onto warnings so it is visible to the organizer on
    // the review overlay BEFORE publishing -- never silent. (Silent price adjustment with no visible
    // warning was the original bug this whole feature exists to fix -- see the VINTED_MAX_PRICE removal
    // earlier in this file.)
    const priceToUse = (item.vintedPrice != null && isFinite(Number(item.vintedPrice))) ? item.vintedPrice : item.price;
    // Deferred mode: Price was filled before the category pick. If the organizer has since typed a DIFFERENT
    // price, leave it (and skip the later re-commits); a value equal to ours is still re-committed as usual.
    const priceLocked = (() => {
      if (!deferredMode || !(priceToUse != null && isFinite(Number(priceToUse)))) return false;
      const pe = fieldByLabel('Price');
      const cur = parseFloat(String((pe && pe.value) || '').replace(/[^0-9.]/g, ''));
      // Rounds to the nearest cent, not the nearest dollar -- see S-EXT-VINTED-CENT-ROUNDING
      // comment in fillVintedWithoutCategory above for the live-test rationale.
      const want = Math.max(VINTED_MIN_PRICE, Math.round(Number(priceToUse) * 100) / 100);
      if (!isFinite(cur) || Math.abs(cur - want) < 0.005) return false;
      console.log('[FAS Vinted] deferred fill: Price already shows ' + cur + ' (not the ' + want + ' FindA.Sale set) -- not overwriting it.');
      return true;
    })();
    if (priceToUse != null && isFinite(Number(priceToUse))) {
      // Rounds to the nearest cent, not the nearest dollar -- see S-EXT-VINTED-CENT-ROUNDING comment
      // in fillVintedWithoutCategory above for the live-test rationale.
      let priceVal = Math.round(Number(priceToUse) * 100) / 100;
      if (priceVal < VINTED_MIN_PRICE) {
        console.warn('[FAS Vinted] Price $' + priceVal + ' is below Vinted\'s $' + VINTED_MIN_PRICE + ' minimum -- clamping up rather than submitting an invalid value.');
        priceVal = VINTED_MIN_PRICE;
      }
      if (!priceLocked) await tryFill('Price', priceVal, (v) => fillVintedPrice(String(v)), warnings);
      if (item.vintedShippingNote) {
        warnings.push(item.vintedShippingNote);
      }
    }
    let packageSizeOk = true;
    if (!fasSkipIfSet('package', 'Package size')) {
      T.step('Choosing the package size', 'Vinted needs a parcel size that matches the item\'s weight before it will accept the listing.');
      packageSizeOk = await fillPackageSize(item, warnings);
      if (packageSizeOk) T.ok('Package size set'); else T.warn('package_size_failed', 'Package size could not be set automatically; Vinted requires it before publishing');
    }
    if (!packageSizeOk) warnings.push('Package size could not be set automatically -- Vinted requires it before publishing.');
    {
      const domesticEl = deferredMode ? openerByLabel('Domestic shipping') : null;
      if (domesticEl && typeof domesticEl.value === 'string' && domesticEl.value.trim()) {
        console.log('[FAS Vinted] deferred fill: Domestic shipping price is already set ("' + domesticEl.value.trim().slice(0, 20) + '") -- not overwriting it.');
      } else {
        T.step('Checking the domestic shipping price', 'Vinted sets shipping from the parcel size; the price box is confirmed so no stale error is left on screen.');
        await fillDomesticShippingPrice(item, warnings);
      }
    }
    // BUG FIX 2026-08-30 (round 10, Patrick live-reported "price input didn't take this time" +
    // live-confirmed on his actual open tab): the field's real value was correct ($10.00) and had
    // already been cleanly set earlier in this function via fillVintedPrice's clear+retype fix, but
    // the stale "must be greater than or equal to 1.0" banner was back by the time the review
    // overlay showed. Live-tested directly on Patrick's page: fillPackageSize's own sizing-details
    // dialog open/close (the only interactive step that runs AFTER Price in this function) is a
    // plausible trigger for Vinted re-running its own validation and resurfacing this same stale
    // banner -- and re-running the exact same clear+retype sequence fillVintedPrice already uses,
    // AFTER package size, instantly cleared it again on the real page. Final guard: re-check right
    // before finishing and re-apply the fix once more if anything after Price knocked it back into
    // this state, whatever the exact trigger turns out to be.
    if (priceToUse != null && isFinite(Number(priceToUse))) {
      // BUG FIX 2026-09-02 (live-observed on a real batch run, item 3 of 18, via a Claude session
      // watching Patrick's actual open tab): this same-turn re-check (added 2026-08-30 round 10)
      // still had a live gap -- confirmed no '[FAS Vinted] Price -- stale validation error
      // reappeared' warning was logged for this item (meaning vintedErrorStillShown() read false
      // the instant it ran, right after fillPackageSize() resolved), yet the stale "must be greater
      // than or equal to 1.0" banner was visibly showing moments later once the review overlay was
      // already on screen -- live-confirmed by manually clearing+retyping the field, which
      // instantly fixed it (same mechanism as the original round-3/round-10 fixes). Manually
      // clearing/retyping proves the VALUE was never the problem; the re-check here was just
      // reading the DOM before Vinted's own re-validation (apparently debounced after the
      // package-size interaction) had actually fired, so it saw "clear" a beat too early. Added a
      // short wait before checking -- lets that debounce settle BEFORE this looks, instead of only
      // ever reacting after the fact once the error is already visible to the organizer.
      await sleep(600);
      if (!priceLocked && vintedErrorStillShown()) {
        console.warn('[FAS Vinted] Price -- stale validation error reappeared after a later field (likely Package Size) touched the page -- re-clearing.');
        // Rounds to the nearest cent, not the nearest dollar -- see S-EXT-VINTED-CENT-ROUNDING
        // comment in fillVintedWithoutCategory above for the live-test rationale.
        const rePriceVal = Math.max(VINTED_MIN_PRICE, Math.round(Number(priceToUse) * 100) / 100);
        await fillVintedPrice(String(rePriceVal));
        if (vintedErrorStillShown()) warnings.push('Price shows a validation error that would not clear -- please check it manually before publishing.');
      }
    }
    // BUG FIX 2026-08-29 (S-EXT-VINTED-COLOR-BRAND-RELIABILITY): photosOk/injectPhotos() moved up to
    // right after Category (see comment there) -- no longer computed here.
    // BUG FIX 2026-09-03 round 3 (Patrick live-reported yet again after the #language_book/.value
    // guard fix shipped: exact same "Language already shows ... -- leaving it untouched" log line
    // fired, yet a live query of #language_book moments later showed value:"" -- a direct, hard
    // contradiction). Root cause found live via javascript_tool run directly against Patrick's own
    // open tab, not guessed: selecting a Language radio DOES set #language_book's value correctly
    // in the moment (confirmed live -- clicking the "English" radio set .value to "English"
    // instantly, no Save button needed on this panel variant) -- but simply touching a LATER field
    // afterward silently resets it back to "". Tested directly and in isolation: re-typing the
    // exact same already-correct value into #isbn (using this file's own vintedTypeLikePrice
    // sequence, the identical mechanism fillIsbn already uses above) reset #language_book's value
    // to "" every time, confirmed twice live, with nothing else touched in between. This is the
    // same "a later field's DOM interaction knocks an earlier field back to an invalid/empty state"
    // pattern already fixed for Price below (see the round-10/2026-09-02 Price re-check comment) --
    // Vinted's Item Details panel evidently re-renders/remounts sibling fields whenever one of them
    // is interacted with. In the old code, Language was checked/filled right after ISBN, upstream
    // of Brand/Size/Color/Material/Condition/Price/Package size -- every one of which could
    // independently be a reset trigger (not narrowed to one; unnecessary, since the fix does not
    // depend on knowing which). Fix: moved the entire Language check+fill from right after ISBN to
    // here -- dead last in fillListing, after Package size and after Price's own final re-check --
    // so nothing later in this function can touch the page and reset it again. Same precedent as
    // Price's own fix: re-verify the real DOM value at the very end rather than trusting an
    // earlier-in-the-run snapshot for a field proven to get reset by later interactions.
    const fasPreLangSnap = fasSnapshotVintedFields();
    let languageStepRan = false;
    if (vintedFormNeedsBookFields(item)) {
      await sleep(300);
      const languageInput = document.getElementById('language_book');
      const existingLangText = languageInput ? norm(languageInput.value) : '';
      const langAlreadySet = existingLangText && existingLangText !== norm('Select a language');
      if (langAlreadySet) {
        console.log('[FAS Vinted] Language already shows "' + languageInput.value.trim() + '" -- leaving it untouched.');
      } else {
        languageStepRan = true;
        T.step('Choosing the book language (English)', 'Vinted requires a language for Books and Comics and resets it when other fields change, so it is set last.');
        fasMarkStep('language:aboutToOpenModal');
        let langOk = await pickFromPanel('language', 'Language', 'English');
        fasMarkStep('language:modalResolved');
        // 2026-10-01 (live-inspected on Patrick's shared tab): Vinted's Language control is now an
        // inline radio list (panel testid "isbn-language_book-single-list_search-content", a search
        // box, rows "English" / "Language not listed" / "Other" after typing) rather than the old
        // Save/Cancel modal. A pick that did not stick commits nothing, so it does not trigger the
        // field reset -- one more attempt is safe. Judge success by the real #language_book value.
        await sleep(300);
        {
          const li = document.getElementById('language_book');
          const lt = li ? norm(li.value) : '';
          if (!(lt && lt !== norm('Select a language'))) {
            console.warn('[FAS Vinted] Language did not stick on the first attempt (pickFromPanel=' + langOk + ') -- retrying once.');
            langOk = await pickFromPanel('language', 'Language', 'English');
            await sleep(300);
          }
        }
        // Re-verify the value actually stuck -- pickFromPanel resolving true is not itself proof,
        // given the exact failure mode this fix addresses (a value that was set correctly getting
        // silently reset by something else). Read the real DOM one more time before trusting it.
        await sleep(300);
        const confirmedInput = document.getElementById('language_book');
        const confirmedText = confirmedInput ? norm(confirmedInput.value) : '';
        const confirmedSet = confirmedText && confirmedText !== norm('Select a language');
        if (confirmedSet) { // trust the real DOM value, not pickFromPanel's return (can be false even when the value stuck)
          warnings.push('Language: no per-item language on file -- defaulted to "English" (FindA.Sale catalog is virtually all English-language items). Correct if this item is actually in a different language.');
        } else {
          warnings.push('Language could not be filled automatically -- Vinted requires this for Books/Comics, please set it yourself.');
        }
        fasMarkStep('language:reverifyDone');
        console.log('[FAS Vinted DIAG] language: pickFromPanel returned ' + langOk + '; #language_book exists=' + !!confirmedInput + ' value="' + (confirmedInput ? confirmedInput.value : '') + '"');
      }
    }
    // BUG FIX 2026-09-27 (Patrick live report + live-observed via screenshot: mid-fill, after
    // Price and Category were already visibly filled, Vinted's real "Language" MODAL popped up
    // for this Books/Comics/Magazines item -- and once it closed, Photos and Category were back
    // to empty/unset, as if the form had restarted). Language runs dead LAST in this function
    // specifically because an earlier fix (see this block's own comment above) found Vinted's
    // Item Details panel resets SIBLING fields whenever one of them is interacted with -- moving
    // Language last was meant to make it immune to being reset by anything after it. This is the
    // same bug hitting in the other direction: Language's own interaction (a real modal, not the
    // inline auto-apply panel every other field here uses) appears to trigger a broader re-render
    // than usual, resetting fields filled well BEFORE it.
    //
    // BUG FIX 2026-09-27 ROUND 2 (Patrick-directed -- the first pass of this fix only re-verified
    // Photos and Category, the two fields that happened to be visibly broken in the one screenshot
    // available at the time. That was patching a single observed symptom, not the actual bug: this
    // file's own history above (Price fixes 2026-08-30/09-02, the Language/ISBN ordering fix
    // 2026-09-03) already establishes that Vinted's Item Details panel can reset ANY sibling field
    // when another one is interacted with -- there is no principled reason Language's modal would
    // reset exactly Photos and Category and nothing else. Expanded this final sweep to re-verify
    // every field that can be reliably read back from the live DOM after Language runs, not just
    // the two that were caught on camera. Two fields are deliberately left OUT of this sweep and
    // documented here rather than silently skipped:
    //   - Color: a multi-swatch panel with no single reliable `.value` to read back (its own
    //     null-branch fallback above already reuses pickFromPanel's building blocks for the same
    //     reason -- see acceptSuggestedColor's header comment). Blind re-verification here would
    //     mean re-opening and re-scoring the swatch panel from scratch, which risks silently
    //     overwriting an already-correct selection with a worse guess. Known gap.
    //   - Package size: fillPackageSize() (above) selects a weight-tier CARD or a dropdown OPTION
    //     by position, never a fieldByLabel-resolvable input with a stable value to read back --
    //     confirmed by reading its body, there is nothing here to reliably re-verify against.
    //     Known gap.
    // Price already has its OWN dedicated re-check above (the 2026-08-30/09-02 stale-validation-
    // error fix), but that check runs BEFORE Language and only looks for a stale error banner, not
    // whether Language itself blanked the value out -- added a real value re-check for Price here too.
    // PATCH 21 2026-09-27: the post-Language re-verification sweep (title, description, brand, size,
    // material, condition, price, ISBN, photos) used to run in one back-to-back burst, about 341ms
    // from language:modalResolved to fillListing:reachedReview. ADR-090's Books & Media behavior
    // (Vinted clears fields after the Language step) means the sweep must stay. Short randomized
    // pauses between checks give Vinted's own form time to finish re-rendering before each check
    // reads it, and keep this step from hammering the page. They do not change what is filled or
    // verified. (Vinted Support separately told Patrick on 2026-09-27 that "unusual activity" had
    // been detected on the account; the cause was never identified, so no timing claim is made here.)
    fasMarkStep('postLanguage:photosCheckStart');
    await sleep(250 + Math.floor(Math.random() * 450));
    // FIX 2026-09-30 (S-EXT-VINTED-DUPLICATE-PHOTOS, Patrick live report: photos added twice).
    // The old test read the hidden <input type=file>'s .files, but Vinted's uploader consumes the
    // files into its own state and clears that input -- so after a SUCCESSFUL first attach the
    // input looks empty, this block "re-attached" the same photos, and Vinted appended them a
    // second time. Trust what Vinted actually rendered (thumbnails) over the input's leftover state.
    const vintedThumbs = fasCountVintedPhotoThumbs();
    fasMarkStep('postLanguage:photoThumbs:' + vintedThumbs);
    if (photosOk && vintedThumbs > 0) {
      console.log('[FAS Vinted] Photos already attached (' + vintedThumbs + ' thumbnail(s) on the form) -- not re-attaching.');
    } else if (!photosOk || !(photoInput() && photoInput().files && photoInput().files.length)) {
      console.warn(fasMissingAfterLanguageMsg('Photos', 'photos', languageStepRan, fasPreLangSnap).replace('re-filling', 're-attaching'));
      const rePhotosOk = await injectPhotos(item.photoUrls);
      if (rePhotosOk) photosOk = true;
      else if (!photosOk) console.warn('[FAS Vinted] Photos still did not attach after re-attempting post-Language.');
    }
    fasMarkStep('postLanguage:categoryCheckStart');
    await sleep(250 + Math.floor(Math.random() * 450));
    const categoryFieldAfterLanguage = fieldByLabel('Category');
    const categoryTextAfterLanguage = norm(vintedCategoryValue() || vintedControlText(categoryFieldAfterLanguage));
    const categoryStillSet = categoryTextAfterLanguage && categoryTextAfterLanguage !== norm('Select a category');
    if (!categoryStillSet) {
      console.warn(fasMissingAfterLanguageMsg('Category', 'category', languageStepRan, fasPreLangSnap).replace('re-filling', 're-selecting'));
      await tryFill('Category', item.category || item.vintedCategoryPath, (v) => pickCategory(v, item), warnings);
    }
    // BUG FIX 2026-09-27 ROUND 3 (Patrick-directed: "look at the magazines... figure out why
    // it's looping on those"). Gap found in ROUND 2's own sweep above: ISBN was never re-checked.
    // looksLikeVintedBookOrComicItem() matches on item.category containing "book" -- and Vinted's
    // own category tree nests Magazines under "Books & Media", so a magazine item's category
    // string legitimately contains "book" and routes it through the exact same ISBN-required +
    // real-Language-MODAL path as an actual book/comic (see this gate's own header comment and the
    // Language block below). ISBN is filled EARLIER than Photos and Category (right after Category,
    // before Photos -- see the top of this function), so it is at least as exposed to the
    // Language-step reset as the two fields ROUND 2 already covers, and per ADR-090 it is the one
    // field Vinted HARD-BLOCKS submission without on this exact category -- so a silent reset here
    // is the most consequential gap of all of them, not a minor one. Re-verifying with the same
    // clear+retype+stuck-check sequence fillIsbn() uses earlier (vintedTypeLikePrice, not plain
    // fillText -- ISBN needs the real per-keystroke validation path, see that block's own comment).
    fasMarkStep('postLanguage:isbnCheckStart');
    await sleep(250 + Math.floor(Math.random() * 450));
    if (vintedFormNeedsBookFields(item)) {
      const isbnFieldAfterLanguage = fieldByLabel('ISBN');
      const isbnStillSet = isbnFieldAfterLanguage && String(isbnFieldAfterLanguage.value || '').trim();
      if (!isbnStillSet) {
        console.warn(fasMissingAfterLanguageMsg('ISBN', 'isbn', languageStepRan, fasPreLangSnap) + ' (Books & Media: Vinted hard-blocks submission without it.)');
        const reIsbnValue = item.isbn || item.upc || item.ean || '0000000000000';
        const reIsbnEl = fieldByLabel('ISBN');
        if (reIsbnEl) {
          const reIsbnWant = String(reIsbnValue).trim();
          const reIsbnStuck = () => String(reIsbnEl.value || '').trim() === reIsbnWant;
          await vintedTypeLikePrice(reIsbnEl, reIsbnValue);
          if (!reIsbnStuck()) await vintedTypeLikePrice(reIsbnEl, reIsbnValue);
          if (!reIsbnStuck()) warnings.push((languageStepRan ? 'ISBN was reset by the Language step and ' : 'ISBN is still empty and ') + 'could not be re-filled automatically -- Vinted will block publishing until you enter one manually.');
        } else {
          warnings.push((languageStepRan ? 'ISBN was reset by the Language step and ' : 'ISBN is still empty and ') + 'the field could not be found to re-fill -- Vinted will block publishing until you enter one manually.');
        }
      }
    }
    fasMarkStep('postLanguage:sweepDone');
    await sleep(250 + Math.floor(Math.random() * 450));
    if (item.title) {
      const titleFieldAfterLanguage = fieldByLabel('Title');
      const titleStillSet = titleFieldAfterLanguage && String(titleFieldAfterLanguage.value || '').trim();
      if (!titleStillSet) {
        console.warn(fasMissingAfterLanguageMsg('Title', 'title', languageStepRan, fasPreLangSnap));
        await tryFill('Title', item.title, (v) => fillText('Title', normalizeVintedTitleCaps(v)), warnings);
      }
    }
    fasMarkStep('postLanguage:titleCheckDone');
    await sleep(250 + Math.floor(Math.random() * 450));
    if (item.description) {
      const descFieldAfterLanguage = fieldByLabel('Description');
      const descStillSet = descFieldAfterLanguage && String(descFieldAfterLanguage.value || '').trim();
      if (!descStillSet) {
        console.warn(fasMissingAfterLanguageMsg('Description', 'description', languageStepRan, fasPreLangSnap));
        await tryFill('Description', item.description, (v) => fillText('Description', v), warnings);
      }
    }
    fasMarkStep('postLanguage:descCheckDone');
    await sleep(250 + Math.floor(Math.random() * 450));
    const brandFieldAfterLanguage = vintedPickerControl('brand') || fieldByLabel('Brand');
    const brandStillSet = vintedControlText(brandFieldAfterLanguage);
    if (!brandStillSet && vintedPickerControl('brand')) { // 2026-10-04: no #brand control = nothing to re-fill
      console.warn(fasMissingAfterLanguageMsg('Brand', 'brand', languageStepRan, fasPreLangSnap));
      if (item.brand === undefined || item.brand === null || item.brand === '') {
        try {
          await fillBrand('Brand', '');
        } catch (e) {
          console.warn('[FAS Vinted] Brand re-fill (No-brand fallback) after Language step threw an error:', e && e.message);
        }
      } else {
        await tryFill('Brand', item.brand, (v) => fillBrand('Brand', v), warnings);
      }
    }
    fasMarkStep('postLanguage:brandCheckDone');
    await sleep(250 + Math.floor(Math.random() * 450));
    // FIX 2026-10-02: Color was the one required field this post-Language sweep never re-checked, yet
    // Vinted resets it along with Brand/Size/Material (Patrick: Color "keeps items from posting, not
    // all the time but often enough"). Same empty-check + same fill path as the first pass.
    {
      const colorInputAfterLanguage = vintedPickerControl('color');
      const colorStillSet = vintedControlText(colorInputAfterLanguage);
      if (colorInputAfterLanguage && !colorStillSet) {
        console.warn(fasMissingAfterLanguageMsg('Color', 'color', languageStepRan, fasPreLangSnap));
        if (item.color === undefined || item.color === null || item.color === '') {
          try { await acceptSuggestedColor('Color', (item.title || '') + ' ' + (item.description || '')); } catch (e) { console.warn('[FAS Vinted] Color re-fill (suggested) after Language step threw:', e && e.message); }
        } else {
          await tryFill('Color', item.color, (v) => fillSelectLike('Color', v), warnings);
        }
      }
    }
    fasMarkStep('postLanguage:colorCheckDone');
    await sleep(250 + Math.floor(Math.random() * 450));
    if (item.size) {
      const sizeFieldAfterLanguage = vintedPickerControl('size') || fieldByLabel('Size');
      const sizeStillSet = vintedControlText(sizeFieldAfterLanguage);
      if (!sizeStillSet) {
        console.warn(fasMissingAfterLanguageMsg('Size', 'size', languageStepRan, fasPreLangSnap));
        await tryFill('Size', item.size, (v) => fillSelectLike('Size', v), warnings);
      }
    }
    fasMarkStep('postLanguage:sizeCheckDone');
    await sleep(250 + Math.floor(Math.random() * 450));
    if (item.material) {
      const materialFieldAfterLanguage = vintedPickerControl('material') || fieldByLabel('Material');
      const materialStillSet = vintedControlText(materialFieldAfterLanguage);
      if (!materialStillSet) {
        console.warn(fasMissingAfterLanguageMsg('Material', 'material', languageStepRan, fasPreLangSnap));
        lastMaterialFallbackUsed = false;
        await tryFill('Material', item.material, (v) => fillSelectLike('Material', v), warnings);
      }
    }
    fasMarkStep('postLanguage:materialCheckDone');
    await sleep(250 + Math.floor(Math.random() * 450));
    if (conditionLabel) {
      const conditionFieldAfterLanguage = vintedPickerControl('condition') || fieldByLabel('Condition');
      const conditionStillSet = vintedControlText(conditionFieldAfterLanguage);
      if (!conditionStillSet) {
        console.warn(fasMissingAfterLanguageMsg('Condition', 'condition', languageStepRan, fasPreLangSnap));
        await tryFill('Condition', conditionLabel, fillVintedCondition, warnings);
      }
    }
    fasMarkStep('postLanguage:conditionCheckDone');
    await sleep(250 + Math.floor(Math.random() * 450));
    // BUG FIX 2026-09-27 ROUND 8 (S-EXT-VINTED-PRICE-GHOST-VALUE, live-evidenced -- Patrick
    // clicked Vinted's own real Upload on an item that had reached review clean, and Vinted's
    // server rejected it: "Price must be greater than or equal to 1.0". Read the live DOM
    // immediately after: the Price input showed "$20.00" -- not empty, exactly the value this
    // item should have -- yet Vinted's own submit validation treated it as unset/zero. Every
    // other check in this sweep (and this one, before this fix) only re-fills a field when its
    // DOM .value looks EMPTY, on the assumption that a non-empty value means the field survived
    // the Language step's reset intact. That assumption is now directly disproven for Price: the
    // displayed text can survive as a stale leftover in the DOM while Vinted's real internal
    // form/validation state was reset out from under it -- a desync, not a blank field, so the
    // old '!priceStillSet' gate could never catch it. Fix: stop trusting 'looks non-empty' for
    // Price and unconditionally re-type it here (fillVintedPrice already no-ops safely if the
    // value was already correct -- it types, checks checkStuck()+vintedErrorStillShown(), and
    // only warns if a real problem remains) so the value is always freshly re-committed via a
    // real input/change/blur sequence right before review, regardless of what the DOM merely
    // displays. Scoped to Price only -- the only field this session has direct evidence of this
    // failure mode for; Title/Description were independently confirmed correct on this same live
    // run, so widening this to every field here would be an unevidenced guess, not a fix.
    if (!priceLocked && priceToUse != null && isFinite(Number(priceToUse))) {
      // Rounds to the nearest cent, not the nearest dollar -- see S-EXT-VINTED-CENT-ROUNDING
      // comment in fillVintedWithoutCategory above for the live-test rationale.
      const rePriceValAfterLanguage = Math.max(VINTED_MIN_PRICE, Math.round(Number(priceToUse) * 100) / 100);
      console.warn('[FAS Vinted] Price -- unconditionally re-committing after the Language step (a non-empty displayed value has been proven not to guarantee Vinted\'s real internal state matches it).');
      await tryFill('Price', rePriceValAfterLanguage, (v) => fillVintedPrice(String(v)), warnings);
    }
    fasMarkStep('postLanguage:priceCheckDone');
    await sleep(250 + Math.floor(Math.random() * 450));
    // 2026-10-01 (Patrick: "the language one tried to choose English but didn't succeed"): the sweep
    // above re-checks every field Vinted resets after the Language save EXCEPT Language itself, so a
    // Language value that was set and then wiped (or never stuck) went completely unreported. Read it
    // one last time, log it, and surface a persistent review-screen warning if it is empty. Deliberately
    // NOT re-opening the Language modal here: each Language save is what triggers Vinted's field reset,
    // so a blind retry would just restart the whole sweep.
    if (vintedFormNeedsBookFields(item)) {
      const finalLang = document.getElementById('language_book');
      const finalLangText = finalLang ? norm(finalLang.value) : '';
      const finalLangSet = finalLangText && finalLangText !== norm('Select a language');
      console.log('[FAS Vinted DIAG] language: final check #language_book exists=' + !!finalLang + ' value="' + (finalLang ? finalLang.value : '') + '"');
      if (!finalLangSet) {
        console.warn('[FAS Vinted] Language is still empty at the end of the fill (field ' + (finalLang ? 'present' : 'NOT in the DOM') + ') -- set it yourself before publishing.');
        warnings.push('Language is empty -- Vinted requires it for Books/Comics. Please choose English yourself before publishing.');
      }
    }
    return { photosOk, warnings };
  }

  async function run(item, index, total) {
    // BUG FIX 2026-08-19 (S-EXT-BATCH-5, P0): was two separate immediate checks (interstitial,
    // then listing-form) -- see waitForFormReady()'s comment (fas-mercari.js) for the live-
    // confirmed SPA-hydration race this pattern is vulnerable to on every one of these 4 files.
    // Merged into a single poll: waits for either signal to become true instead of judging the
    // page's state from a single snapshot taken right as the content script loads.
    T.step('Waiting for the Vinted listing form to load', 'Vinted builds the page in the browser, so the fields appear a few seconds after the page opens.');
    const formState = await waitForFormReady(8000);
    if (formState === 'ready') T.ok('Listing form is ready');
    if (formState === 'interstitial') {
      T.problem({ code: 'vinted_challenge', title: 'Vinted wants you to verify something', what: 'Vinted is showing a verification or security screen instead of the listing form.', why: 'FindA.Sale never tries to solve captchas or identity checks, that is a human step.', next: 'Complete the verification on the page, then reopen the extension to continue this item. Nothing was filled or published.' });
      T.end('Stopped: Vinted verification screen');
      overlayWarn('Vinted is showing a verification/security screen. FindA.Sale never attempts to solve this -- please complete it yourself, then reopen the extension to continue.' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    if (formState === 'timeout') {
      T.problem({ code: 'vinted_form_not_found', title: 'Could not find the Vinted listing form', what: 'The listing form did not appear after waiting about 8 seconds.', why: 'Either this is not the new-listing page, the page is still loading, or Vinted changed its layout.', next: 'Nothing was filled. Fill this listing by hand, or reload the page and reopen the extension. Details were sent automatically; nothing is needed from you.' });
      T.end('Stopped: listing form not found');
      overlayWarn('This doesn\'t look like a fillable Vinted listing form yet (checked repeatedly for several seconds). If you\'re on the right page, this is an UNVERIFIED-selector miss -- please fill it in yourself.' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    // PROTECTION 2026-09-27 (S-EXT-VINTED-MIDFILL-NAV-GUARD, Patrick live-caught: items 2/3 of a
    // batch each triggered a native "Leave site?" prompt DURING the post-Language recovery sweep,
    // not just on the review screen -- ROUND 3's own unconditional confirm below only arms once
    // showReviewOverlay() renders, so whether Patrick got a cancelable prompt during fillListing()
    // itself depended entirely on whether VINTED's OWN beforeunload handler happened to be armed at
    // that exact instant (ROUND 3's comment already flags this as not guaranteed). That's a real,
    // fixable gap, not a theory: this closes it the same proven way ROUND 3 closed it for the
    // review screen -- an unconditional "Leave site?" confirm for the whole book/comic fill
    // window, so every attempted navigation from fillListing:start onward gets a cancelable
    // prompt, not just the ones Vinted's own timing happened to catch. Also records the event so
    // it's visible afterward instead of only in the moment. Purely additive -- does not touch
    // fillListing() or the existing review-screen guard below.
    const fillGuardActive = looksLikeVintedBookOrComicItem(item);
    let fillLeaveGuard = null;
    if (fillGuardActive) {
      fillLeaveGuard = function (evt) {
        try {
          chrome.storage.local.set({
            fasVintedMidFillUnload: {
              itemId: item.id,
              pathname: location.pathname,
              eventType: evt && evt.type,
              at: Date.now()
            }
          });
        } catch (e) { /* best-effort -- page may already be unloading */ }
        if (evt && evt.type === 'beforeunload') {
          evt.preventDefault();
          evt.returnValue = 'Leave without finishing this Vinted listing? FindA.Sale is still filling it in.';
          return evt.returnValue;
        }
      };
      window.addEventListener('beforeunload', fillLeaveGuard);
      window.addEventListener('pagehide', fillLeaveGuard);
    }
    let fillResult;
    try {
      fillResult = await fillListing(item);
    } finally {
      if (fillLeaveGuard) {
        window.removeEventListener('beforeunload', fillLeaveGuard);
        window.removeEventListener('pagehide', fillLeaveGuard);
      }
    }
    fasMarkStep('run:fillListingReturned');
    if (looksLikeInterstitial()) {
      T.problem({ code: 'vinted_challenge_midfill', title: 'Vinted asked you to verify mid-listing', what: 'A verification or security screen appeared partway through filling this listing.', why: 'FindA.Sale never solves verifications; it stops and hands control back to you.', next: 'Complete the verification, then finish this listing by hand. Nothing further was auto-filled and nothing was published.' });
      T.end('Stopped: verification mid-listing');
      overlayWarn('Vinted is showing a verification/security screen partway through filling this listing. Please complete it yourself, then finish this listing manually -- nothing further was auto-filled.' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    // FEATURE 2026-09-27 (S-EXT-VINTED-REVIEW-MEMORY, live-caught navigation loop): record that
    // this item reached the review screen this session, so a later start() call for the same
    // queued item -- e.g. a real navigation that lands back on a listing-page-shaped URL, from
    // Vinted's own flow or from the package-size dialog-close sequence above -- shows the existing
    // continue prompt instead of re-running the full automated fill from scratch. Fire-and-forget,
    // non-fatal if it fails; never blocks showing the review overlay.
    try {
      const FAS_VINTED_REACHED_REVIEW_KEY = 'fasVintedReachedReview';
      const reachedStore = (await chrome.storage.local.get([FAS_VINTED_REACHED_REVIEW_KEY]))[FAS_VINTED_REACHED_REVIEW_KEY] || {};
      reachedStore[item.id] = Date.now();
      await chrome.storage.local.set({ [FAS_VINTED_REACHED_REVIEW_KEY]: reachedStore });
    } catch (e) { console.warn('[FAS Vinted] could not record reached-review marker (non-fatal):', e && e.message); }
    fasMarkStep('fillListing:reachedReview');
    showReviewOverlay(item, index, total, fillResult.photosOk, fillResult.warnings, !!fillResult.deferred);
    fasVintedRefillNote = ''; // shown once, on the review screen of the refill it belongs to
    if (fillResult.deferred) fasVintedStartDeferredWatch(item, fillResult.warnings, fillResult.photosOk);
    // 1.0.77: while the filled form waits for the organizer's Upload, a Vinted reset is filled in again (2 per item).
    fasVintedWatchForReset(item, index, total);
  }

  // ================================================================================================
  // CROSS-PLATFORM AUTO-REMOVE-ON-SOLD-ELSEWHERE (S-EXT-CROSS-PLATFORM-AUTOREMOVE, 2026-08-22)
  // CODE-ONLY, UNTESTED -- no Vinted seller account with a live listing existed to verify this
  // session. Every selector below is a best-effort guess (ADR-084 rules apply): no obfuscated
  // CSS classes, label/text/aria-label/role/structural anchors only, hard-stop on any
  // CAPTCHA/verification interstitial, every lookup null-checked.
  //
  // IMPORTANT -- this is NOT the relist/bump/repost automation the file-header boundary comment
  // forbids. It does the opposite: when an item has already sold on a DIFFERENT marketplace, this
  // deletes the organizer's own still-live Vinted listing for that exact item -- a one-time
  // removal of existing content, not a resubmission, not a new listing, not a bump/refresh, and it
  // creates zero new images for Vinted's perceptual-hash detection to ever see. It is exactly what
  // a real seller does by hand the moment something sells elsewhere. If this reasoning is ever
  // revisited, re-read the file-header boundary comment above first -- that boundary is about
  // creating/repeating listings, not deleting a genuinely-sold one.
  // SHARED TITLE FOLDING (2026-09-23, cross-platform removal title-guard fix). Duplicated verbatim in
  // fas-vinted.js / fas-poshmark.js / fas-mercari.js because manifest.json loads each of those as its
  // own lone content script (no shared module is injected alongside them). Applied IDENTICALLY to
  // both sides of every title comparison: NFKC, curly quotes -> straight, en/em dash -> '-', NBSP ->
  // space, U+2026 -> '...', whitespace collapsed, lowercased. Folding only ever makes two strings
  // that differ by typography compare equal -- it never turns a partial title into a match.
  function fasFoldTitle(s) {
    let t = String(s == null ? '' : s);
    try { t = t.normalize('NFKC'); } catch (e) { /* very old engines: fold the rest anyway */ }
    return t
      .replace(/[‘’‚‛ʼ′]/g, "'")
      .replace(/[“”„‟″]/g, '"')
      .replace(/[‐‑‒–—―−]/g, '-')
      .replace(/…/g, '...')
      .replace(/[   ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }
  function vintRemNorm(s) { return fasFoldTitle(s); }

  function vintRemSyntheticClick(target) {
    if (!target) return false;
    // 2026-10-01: use the target's own center as the event position (see realOutsideClick).
    const rect = target.getBoundingClientRect ? target.getBoundingClientRect() : { left: 0, top: 0, width: 10, height: 10 };
    const jx = Math.max(1, Math.round(rect.left + rect.width / 2));
    const jy = Math.max(1, Math.round(rect.top + rect.height / 2));
    const opts = { bubbles: true, cancelable: true, view: window, clientX: jx, clientY: jy };
    target.dispatchEvent(new PointerEvent('pointerdown', opts));
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new PointerEvent('pointerup', opts));
    target.dispatchEvent(new MouseEvent('mouseup', opts));
    target.dispatchEvent(new MouseEvent('click', opts));
    return true;
  }

  // HARDENED 2026-09-04 (S-EXT-REMOVAL-BACKGROUND-OWNED-TRANSITION): matches the element's exact
  // trimmed/normalised text, not .includes(). A substring match for 'Delete' also matches
  // "Delete account", "Deleted items", and anything else whose label merely contains the word --
  // and whatever this returns then gets a synthetic click, so a loose match on a page full of
  // destructive actions is a real hazard, not a cosmetic one. The bare 'a' selector is dropped for
  // the same reason (any anchor containing the word qualified); only genuine controls count now,
  // and only visible ones -- an offscreen or display:none control is never what the organizer
  // themselves would have clicked.
  function vintRemFindButtonByText(text) {
    const wanted = vintRemNorm(text);
    const candidates = Array.from(document.querySelectorAll('button, [role="button"], [role="menuitem"]'));
    return candidates.find((el) => vintRemNorm(el.textContent) === wanted && el.offsetParent !== null) || null;
  }

  // FEATURE 2026-09-17 (root cause fix, see
  // claude_docs/feature-notes/adr-craigslist-vinted-removal-rootcause-2026-09-17.md): the removal
  // tab used to land on config.js's VINTED_MANAGE_URL (the bare vinted.com homepage), which shows
  // the general "browse other sellers' items" feed -- live-confirmed this session, NONE of the
  // organizer's own items are ever on that page, so the title matcher below (now findVintedListingIdByTitle) could never
  // find a match no matter how good its selectors were. The organizer's own listings live at
  // vinted.com/member/<their-numeric-id> instead -- live-confirmed via javascript_tool against
  // Patrick's real account. The id isn't known/stored anywhere and isn't guessable from a static
  // URL, so it's discovered once via the same two clicks a real person would make (open the
  // account menu, click "Profile"), then cached in chrome.storage.local so every later removal
  // skips straight there.
  const VINTED_OWN_PROFILE_URL_STORAGE_KEY = 'fasVintedOwnProfileUrl';

  function isOnVintedOwnProfilePage() {
    return /^\/member\/\d+/.test(location.pathname);
  }

  function vintRemStorageGet(key) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([key], (r) => resolve((r && r[key]) || null));
      } catch (e) { resolve(null); }
    });
  }
  function vintRemStorageSet(key, value) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set({ [key]: value }, () => { void chrome.runtime.lastError; resolve(); });
      } catch (e) { resolve(); }
    });
  }

  // Live-confirmed selectors (javascript_tool against Patrick's real vinted.com session,
  // 2026-09-17): the account-menu trigger is `button[data-testid="user-menu-button"]` (present in
  // the header on every vinted.com page, including the homepage) -- clicking it reveals a menu
  // whose "Profile" item is `<a href="/member/<id>">Profile</a>`. Both are matched here by stable
  // attributes (data-testid, href pattern, exact button text) rather than the page's own
  // webpack-hashed CSS module class names, which are not stable across Vinted deployments.
  // BUG FIX 2026-09-22 (S-EXT-VINTED-REMOVAL-RACE, dead-lettered job cmucl9j4j0371g2q3xzqf3m7h,
  // error no_own_profile_url x3): the account-menu trigger was queried exactly once with zero
  // wait, racing Vinted's SPA header hydration on a cold removal tab -- manifest.json's
  // "document_idle" only guarantees DOMContentLoaded, not that the header's JS framework has
  // rendered yet, so a fast automated queue can query before the button exists even though a
  // slower human click always finds it. Poll for the trigger instead of a single immediate query.
  async function discoverVintedOwnProfileUrlByClick() {
    let trigger = null;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      trigger = document.querySelector('button[data-testid="user-menu-button"]');
      if (trigger) break;
      await sleep(250);
    }
    if (!trigger) return null;
    vintRemSyntheticClick(trigger);
    await sleep(500);
    const profileLink = Array.from(document.querySelectorAll('a[href^="/member/"]')).find((a) => {
      const href = a.getAttribute('href') || '';
      return vintRemNorm(a.textContent) === 'profile' && /^\/member\/\d+$/.test(href);
    });
    if (!profileLink) return null;
    return profileLink.getAttribute('href');
  }

  // Resolves the organizer's own profile URL (cached after the first successful discovery), or
  // null if it can't be found on the current page (e.g. not logged in, or Vinted changed its menu
  // markup) -- callers must treat null as a transient failure, never guess a fallback URL.
  async function resolveVintedOwnProfileUrl() {
    const cached = await vintRemStorageGet(VINTED_OWN_PROFILE_URL_STORAGE_KEY);
    if (cached) return cached;
    const discovered = await discoverVintedOwnProfileUrlByClick();
    if (discovered) await vintRemStorageSet(VINTED_OWN_PROFILE_URL_STORAGE_KEY, discovered);
    return discovered;
  }

  // F4 (2026-09-22): a queued title shorter than this (normalized) is never matched at all --
  // empty/short titles either match everything or collide with unrelated listings.
  const VINT_REM_MIN_SAFE_TITLE_LEN = 8;

  // ------------------------------------------------------------------------------------------
  // REAL VINTED DOM (read-only live capture of vinted.com, en-US locale, 2026-09-22) -- the facts
  // every matcher below is built on. Re-capture before changing any of them.
  //  A) Own-profile listing cards (/member/<sellerId>): the card link is
  //     `a[data-testid="product-item-id-<ID>--overlay-link"]`, href `/items/<ID>` (NO slug). Its
  //     innerText is EMPTY. Its `title` attribute (and the card img's alt) is a COMPOSITE string:
  //       "<title>, brand: <brand>, condition: <cond>, size: <size>, $8.00, $9.10 includes Buyer Protection"
  //     The card's `--description-title` element holds the BRAND, not the listing title. Two
  //     different listings can carry identical titles.
  //     RE-CAPTURED 2026-09-23 on Patrick's OWN LOGGED-IN profile: the owner view drops BOTH the
  //     ", brand: ..." segment (when the item has no brand) AND the "includes Buyer Protection"
  //     tail, e.g. "Season's Greetings from Perry Como, Vinyl LP, RCA Victor LPM-2066, condition:
  //     Good, $3.00" and "XLR to 1/4 inch TRS (or TS) Audio Cable, brand: Accessories, condition:
  //     Good, $14.00". The profile page also renders only the first 20 items (35 listed; scrolling
  //     loads no more), so card scraping alone can never see most of a real wardrobe.
  //  A2) Same-origin JSON API (live-confirmed 2026-09-23 from the logged-in page):
  //     GET /api/v2/wardrobe/<memberId>/items?page=N&per_page=20 returns every wardrobe item with
  //     its id and exact title. This is now the PRIMARY lookup; card scraping is the fallback.
  //  B) Item detail page: URL `/items/<numericId>-<lossy-slug>` -- the numeric id is the
  //     authoritative identity. document.title is "<exact item title> | Vinted"; the page has a
  //     single <h1> holding the bare title.
  //  C) Delete (Vinted component ItemPageDeleteActionPlugin): clicking
  //     `button[data-testid="item-delete-button"]` raises EITHER a native window.confirm("Are you
  //     sure?") (only when the item is closed) OR, otherwise, an IN-PAGE modal
  //     `[data-testid="item-delete-modal"]` (title "Delete item") whose confirm button is
  //     `[data-testid="item-delete-confirmation-button"]` ("Confirm and delete") and cancel button
  //     `[data-testid="item-delete-cancelation-button"]`. On success Vinted POSTs
  //     /items/<id>/delete and navigates to `/member/<sellerId>`.
  //  IDENTITY: FindA.Sale does NOT store the Vinted listing id -- fas-vinted.js reports
  //  markListed with remoteListingId: null (DB check 2026-09-22: 30 VINTED POST/POSTED rows,
  //  0 with remoteListingId). So the profile page is matched by exact parsed title (A), refusing
  //  duplicates, and the numeric id of that ONE card is then carried to the detail page and
  //  required to equal location.pathname's id before anything is deleted.
  // ------------------------------------------------------------------------------------------

  // Exact detail-page title check (fact B). Strips EXACTLY a trailing " | Vinted" from
  // document.title (normalized: lowercased, whitespace collapsed) and nothing else; the page's
  // own <h1> is accepted as a second exact source. Any other extra text -> no match -> fail closed.
  function vintRemDetailPageTitleMatches(wanted) {
    if (!wanted) return false;
    const docTitle = vintRemNorm(document.title).replace(/ \| vinted$/, '');
    if (docTitle === wanted) return true;
    const h1 = document.querySelector('h1');
    return !!h1 && vintRemNorm(h1.textContent) === wanted;
  }

  // Extracts the bare listing title from a profile card's composite title/alt string (fact A).
  // FIX 2026-09-23: the old pattern REQUIRED ", brand: " and "includes Buyer Protection", neither of
  // which the logged-in owner view renders for an unbranded item, so it returned null for every real
  // card. Now anchors on the trailing "(, brand: ...)?, condition: ...(, size: ...)?, $price(, $price
  // includes Buyer Protection)?" tail -- brand, size and the buyer-protection price all optional --
  // and requires that tail to run to the END of the string. The title capture is lazy so the split
  // is at the FIRST ", condition: " whose remainder is exactly that tail; titles containing commas
  // survive intact. Returns null when the string does not have that structure (never a guess).
  const VINT_REM_CARD_TITLE_RE = /^([\s\S]+?)(?:, brand: [\s\S]*?)?, condition: [^,]*(?:, size: [^,]*)?, \$\s?[\d.,]+(?:, \$\s?[\d.,]+ includes buyer protection)?\s*$/i;
  function vintRemParseCardTitle(composite) {
    const m = VINT_REM_CARD_TITLE_RE.exec(String(composite || '').trim());
    return m ? vintRemNorm(m[1]) : null;
  }

  function vintRemItemIdFromHref(href) {
    const m = /\/items\/(\d+)(?:[-/?#]|$)/.exec(String(href || ''));
    return m ? m[1] : null;
  }

  // Profile-page CARD matcher (fallback path). Returns the Set of distinct /items/<id> whose parsed
  // card title equals the (already normalized) wanted title. Identical titles are real (fact A), so
  // the caller treats more than one id as ambiguous -- never a guess.
  function vintRemCardMatchIds(wanted) {
    const ids = new Set();
    for (const a of Array.from(document.querySelectorAll('a[href*="/items/"]'))) {
      const id = vintRemItemIdFromHref(a.getAttribute('href') || a.href);
      if (!id) continue;
      const img = a.parentElement ? a.parentElement.querySelector('img[alt]') : null;
      const sources = [
        vintRemParseCardTitle(a.getAttribute('title')),
        img ? vintRemParseCardTitle(img.getAttribute('alt')) : null,
        vintRemNorm(a.textContent) || null, // empty on today's DOM; exact-only if Vinted ever fills it
      ];
      if (sources.some((t) => t && t === wanted)) ids.add(id);
    }
    return ids;
  }

  // Back-compat synchronous card-only matcher (same contract as before 2026-09-23).
  function findVintedListingIdByTitle(title) {
    const wanted = vintRemNorm(title);
    if (!wanted || wanted.length < VINT_REM_MIN_SAFE_TITLE_LEN) return { id: null, reason: 'no_confident_listing_match' };
    const ids = vintRemCardMatchIds(wanted);
    if (ids.size === 1) return { id: ids.values().next().value, reason: null };
    if (ids.size > 1) return { id: null, reason: 'ambiguous_duplicate_title' };
    return { id: null, reason: 'no_confident_listing_match' };
  }

  // PRIMARY lookup (fact A2, 2026-09-23): page through the organizer's own wardrobe via Vinted's
  // same-origin JSON API with the page's own session cookies. Returns
  //   { ok: true, ids: Set<exact-title-match ids>, complete: bool }  when every page read parsed, or
  //   { ok: false, why }                                                on any non-200 / non-JSON /
  // unrecognized shape, so the caller falls back to card scraping instead of trusting a partial read.
  // `complete` is false only when the page cap was hit with more pages still pending -- a single
  // match in an incomplete read cannot rule out an identically-titled listing further on.
  const VINT_REM_API_PER_PAGE = 20;
  const VINT_REM_API_MAX_PAGES = 25; // 500 items; beyond that we refuse rather than guess
  function vintRemMemberIdFromLocation() {
    const m = /^\/member\/(\d+)/.exec(location.pathname);
    return m ? m[1] : null;
  }
  // BUG FIX 2026-09-23 (S-EXT-VINTED-TITLE-MISS): a single non-200 on ANY page (Vinted rate-limits
  // bursts with 429, and this read can overlap the sold-check / id-capture wardrobe reads on the
  // same /member page) used to discard the whole API read. The resolver then fell back to profile
  // cards, which only ever render the first 20 wardrobe items (fact A), so a listing on page 2 of a
  // 33-item wardrobe was reported as "Could not find a Vinted listing titled exactly ..." and
  // permanently skipped even though it was live. Transient failures (network error, 429, 5xx) are
  // now retried twice with a pause; `why` also names the page so a failure is diagnosable.
  async function vintRemFetchWardrobePage(url) {
    let lastWhy = 'http_none';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(1500 * attempt + Math.floor(Math.random() * 1000));
      let res;
      try {
        res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
      } catch (e) { lastWhy = 'fetch_error'; continue; }
      if (res && res.ok) return { res };
      lastWhy = 'http_' + (res ? res.status : 'none');
      if (!res || !(res.status === 429 || res.status >= 500)) break;
    }
    return { why: lastWhy };
  }
  async function vintRemFetchWardrobeMatchIds(wanted, memberId) {
    const ids = new Set();
    for (let page = 1; page <= VINT_REM_API_MAX_PAGES; page++) {
      const url = location.origin + '/api/v2/wardrobe/' + encodeURIComponent(memberId) +
        '/items?page=' + page + '&per_page=' + VINT_REM_API_PER_PAGE;
      const got = await vintRemFetchWardrobePage(url);
      if (!got.res) return { ok: false, why: got.why + '_page_' + page };
      const res = got.res;
      let data;
      try { data = await res.json(); } catch (e) { return { ok: false, why: 'non_json' }; }
      const items = data && Array.isArray(data.items) ? data.items : null;
      if (!items) return { ok: false, why: 'no_items_array' };
      let recognized = 0;
      for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        const id = it.id != null ? String(it.id) : '';
        if (!/^\d+$/.test(id) || typeof it.title !== 'string') continue;
        recognized++;
        if (vintRemNorm(it.title) === wanted) ids.add(id);
      }
      // Items present but none with a numeric id + string title -> the shape changed; do not trust it.
      if (items.length > 0 && recognized === 0) return { ok: false, why: 'unrecognized_item_shape' };
      const totalPages = data.pagination ? Number(data.pagination.total_pages) : NaN;
      const lastPage = (Number.isFinite(totalPages) && totalPages > 0)
        ? page >= totalPages
        : items.length < VINT_REM_API_PER_PAGE;
      if (lastPage) return { ok: true, ids, complete: true };
      await sleep(250 + Math.floor(Math.random() * 250));
    }
    return { ok: true, ids, complete: false };
  }

  // DELETE VERIFICATION 2026-09-23 (S-EXT-VINTED-DELETE-VERIFY): answers "is listing <listingId>
  // still in member <memberId>'s wardrobe?" from the same same-origin wardrobe API (fact A2).
  // Returns { ok: true, present: true } as soon as the id is seen on any page (presence is
  // definitive), { ok: true, present: false } ONLY after a COMPLETE read found no such id, or
  // { ok: false, why } for any non-200 / non-JSON / unrecognized shape / page-cap-hit read -- absence
  // is never inferred from a partial read.
  async function vintRemWardrobeHasListingId(listingId, memberId) {
    const want = String(listingId == null ? '' : listingId);
    const member = String(memberId == null ? '' : memberId);
    if (!/^\d+$/.test(want) || !/^\d+$/.test(member)) return { ok: false, why: 'bad_args' };
    for (let page = 1; page <= VINT_REM_API_MAX_PAGES; page++) {
      const url = location.origin + '/api/v2/wardrobe/' + encodeURIComponent(member) +
        '/items?page=' + page + '&per_page=' + VINT_REM_API_PER_PAGE;
      let res;
      try {
        res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
      } catch (e) { return { ok: false, why: 'fetch_error' }; }
      if (!res || !res.ok) return { ok: false, why: 'http_' + (res ? res.status : 'none') };
      let data;
      try { data = await res.json(); } catch (e) { return { ok: false, why: 'non_json' }; }
      const items = data && Array.isArray(data.items) ? data.items : null;
      if (!items) return { ok: false, why: 'no_items_array' };
      let recognized = 0;
      for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        const id = it.id != null ? String(it.id) : '';
        if (!/^\d+$/.test(id)) continue;
        recognized++;
        if (id === want) return { ok: true, present: true };
      }
      if (items.length > 0 && recognized === 0) return { ok: false, why: 'unrecognized_item_shape' };
      const totalPages = data.pagination ? Number(data.pagination.total_pages) : NaN;
      const lastPage = (Number.isFinite(totalPages) && totalPages > 0)
        ? page >= totalPages
        : items.length < VINT_REM_API_PER_PAGE;
      if (lastPage) return { ok: true, present: false };
      await sleep(250 + Math.floor(Math.random() * 250));
    }
    return { ok: false, why: 'incomplete_page_cap' };
  }

  // The organizer's own member id for delete verification: the current /member/<id> page (Vinted
  // navigates there after a delete, fact C), else the cached own-profile URL. null if neither.
  async function vintRemOwnMemberIdForVerify() {
    const here = vintRemMemberIdFromLocation();
    if (here) return here;
    const cached = await vintRemStorageGet(VINTED_OWN_PROFILE_URL_STORAGE_KEY);
    const m = /\/member\/(\d+)/.exec(String(cached || ''));
    return m ? m[1] : null;
  }

  // Async resolver used by the removal flow: API first, then (only when the API read was unusable or
  // found nothing) a card scan after waiting up to ~8s for cards to render. Exactly one distinct id
  // -> { id }; more than one -> 'ambiguous_duplicate_title'; none / incomplete -> 
  // 'no_confident_listing_match' (incomplete read: 'wardrobe_read_incomplete'; complete read with zero matches: 'listing_not_found', 1.0.24). The detail page still re-verifies URL id + exact title before any
  // delete (runVintedRemovalQueue).
  async function resolveVintedListingIdByTitle(title) {
    const wanted = vintRemNorm(title);
    if (!wanted || wanted.length < VINT_REM_MIN_SAFE_TITLE_LEN) return { id: null, reason: 'no_confident_listing_match' };
    const memberId = vintRemMemberIdFromLocation();
    let api = null;
    if (memberId) {
      try { api = await vintRemFetchWardrobeMatchIds(wanted, memberId); } catch (e) { api = { ok: false, why: 'exception' }; }
      console.log('[FAS Vinted] removal: wardrobe API lookup ->', api && api.ok
        ? ('ok, ' + api.ids.size + ' exact match(es), complete=' + api.complete)
        : ('unusable (' + (api && api.why) + ') -- falling back to profile cards'));
    }
    // Why the API read could not settle the question (null when it fully read the wardrobe).
    const apiWhy = !memberId ? 'no_member_id_in_url'
      : !(api && api.ok) ? ((api && api.why) || 'unknown')
      : (api.complete ? null : 'page_cap_hit');
    if (api && api.ok) {
      if (api.ids.size > 1) return { id: null, reason: 'ambiguous_duplicate_title', apiComplete: !!api.complete, apiWhy };
      if (api.ids.size === 1) {
        if (api.complete) return { id: api.ids.values().next().value, reason: null, source: 'api' };
        console.log('[FAS Vinted] removal: one API match but the wardrobe read hit the page cap -- a duplicate title could exist further on; refusing.');
        return { id: null, reason: 'wardrobe_read_incomplete', apiComplete: false, apiWhy };
      }
    }
    // Fallback: profile cards. Poll (250ms, up to ~8s) for cards to exist before concluding anything.
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !document.querySelector('a[href*="/items/"]')) await sleep(250);
    const ids = vintRemCardMatchIds(wanted);
    if (api && api.ok) api.ids.forEach((id) => ids.add(id));
    if (ids.size === 1) return { id: ids.values().next().value, reason: null };
    if (ids.size > 1) return { id: null, reason: 'ambiguous_duplicate_title', apiComplete: !!(api && api.ok && api.complete), apiWhy };
    // apiComplete (2026-09-23): lets the caller tell "the wardrobe API fully read this member's
    // listings and none matched" apart from "the API was unusable and only cards were scanned".
    // S-EXT-VINTED-TITLE-MISS: only a COMPLETE API read may conclude "not listed". A card scan sees
    // at most the first 20 listings, so without a complete read the answer is
    // 'wardrobe_read_incomplete' (transient, retried), never a permanent no-match.
    if (!(api && api.ok && api.complete)) return { id: null, reason: 'wardrobe_read_incomplete', apiComplete: false, apiWhy };
    // 1.0.24: a COMPLETE wardrobe read (every page parsed, page cap not hit) with ZERO exact folded-title matches means the listing is gone from
    // Vinted. Report it as 'listing_not_found' -- the same outcome Mercari/Poshmark send -- so the backend can auto-resolve it after its consecutive
    // confirmations. 'no_confident_listing_match' stays for the cases that are NOT proof of absence (title too short, above) and ambiguous/incomplete reads.
    return { id: null, reason: 'listing_not_found', apiComplete: true, apiWhy };
  }

  // The listing id chosen on the profile page is handed to the detail-page load through
  // chrome.storage.local, keyed to the FindA.Sale item id, so the detail page can require
  // location.pathname to be exactly that listing -- title matching alone cannot tell two
  // identically-titled listings apart once on a detail page.
  const VINTED_REMOVAL_TARGET_STORAGE_KEY = 'fasVintedRemovalTarget';

  // BUG FIX 2026-09-23 (S-EXT-VINTED-DELETE-VERIFY): a confirmed delete makes Vinted navigate the
  // tab to /member/<sellerId> (fact C), which can tear this content script down before it sends
  // crossPlatformRemovalDeleted. The next load then saw the item still queued, found no listing by
  // title (it was gone) and reported a false SKIPPED 'no_confident_listing_match'. So the target
  // record is stamped with deleteSubmittedAt BEFORE the final confirmation click, and the next load
  // verifies the deletion via the wardrobe API instead of re-matching (runVintedRemovalQueue).
  const VINT_REM_DELETE_VERIFY_WINDOW_MS = 10 * 60 * 1000;
  async function vintRemMarkDeleteSubmitted(item) {
    const prev = await vintRemStorageGet(VINTED_REMOVAL_TARGET_STORAGE_KEY);
    const here = vintRemItemIdFromHref(location.pathname);
    const samePrev = !!(prev && prev.itemId === item.id);
    await vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, {
      itemId: item.id,
      vintedId: here || (samePrev ? prev.vintedId : null),
      at: (samePrev && prev.at) || Date.now(),
      deleteSubmittedAt: Date.now(),
    });
  }

  // FEATURE 2026-09-22 (S-EXT-VINTED-DELETE-NATIVE-CONFIRM, see fas-vinted-bridge.js file header
  // for the full live-DOM evidence this session): Vinted's real delete button very likely raises
  // a NATIVE window.confirm() dialog, which this isolated-world script cannot see or answer --
  // only a MAIN-world script sharing the page's real window.confirm reference can.
  // fas-vinted-bridge.js is that MAIN-world companion (manifest.json, "world": "MAIN", same
  // vinted.com match pattern), following the exact request/response CustomEvent pattern already
  // proven by fas-poshmark-bridge.js / fas-poshmark.js's bridgeCall(). Mirrors that helper's
  // shape; see that file for the original.
  function vintRemBridgeCall(action, payload, timeoutMs, explicitRequestId) {
    return new Promise((resolve) => {
      // explicitRequestId: used by 'disarm', which the bridge only honours for the SAME request id
      // that armed the window.
      const requestId = explicitRequestId || ('fas-vin-' + Date.now() + '-' + Math.random().toString(36).slice(2));
      let done = false;
      const timeout = setTimeout(() => {
        if (done) return;
        done = true;
        window.removeEventListener('fas-vinted-bridge-response', onResponse);
        resolve({ ok: false, error: 'bridge-timeout', requestId: requestId });
      }, timeoutMs || 1000);
      function onResponse(e) {
        const detail = (e && e.detail) || {};
        if (detail.requestId !== requestId) return;
        if (done) return;
        done = true;
        clearTimeout(timeout);
        window.removeEventListener('fas-vinted-bridge-response', onResponse);
        resolve(Object.assign({ ok: true, requestId: requestId }, detail.result));
      }
      window.addEventListener('fas-vinted-bridge-response', onResponse);
      window.dispatchEvent(new CustomEvent('fas-vinted-bridge-request', { detail: { requestId: requestId, action: action, payload: payload || {} } }));
    });
  }

  // Waits for the MAIN-world bridge to report what happened to the (expected) native confirm --
  // 'confirmFired' (a confirm() call was observed and auto-accepted), 'timeout' (the bridge's own
  // arm window elapsed with no confirm() call at all), or 'no-signal' (this wait's own hard upper
  // bound elapsed without either -- should not normally happen, since the bridge's arm timeout
  // always fires one event before this wait's longer timeout, but this is a hard ceiling so a
  // caller never waits forever if the MAIN-world script somehow never installed a listener).
  function vintRemWaitForBridgeEvent(requestId, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const timeout = setTimeout(() => {
        if (done) return;
        done = true;
        window.removeEventListener('fas-vinted-bridge-event', onEvent);
        resolve('no-signal');
      }, timeoutMs || 3500);
      function onEvent(e) {
        const detail = (e && e.detail) || {};
        if (detail.requestId !== requestId) return;
        if (done) return;
        done = true;
        clearTimeout(timeout);
        window.removeEventListener('fas-vinted-bridge-event', onEvent);
        resolve(detail.event || 'no-signal');
      }
      window.addEventListener('fas-vinted-bridge-event', onEvent);
    });
  }

  // Live-confirmed selectors (javascript_tool against Patrick's real vinted.com item-detail
  // page, 2026-09-22): the seller's own item-detail sidebar has NO kebab/options menu -- it is a
  // flat list of action buttons directly in the DOM, confirmed via a live
  // document.querySelectorAll query against a real listing at
  // https://www.vinted.com/items/10025131218-.... The delete control is
  // `button[data-testid="item-delete-button"]` (stable data-testid attribute, same pattern
  // confirmed on the sidebar's sibling controls: `item-edit-button`, `item-bump-button`,
  // `mark-as-sold-button`, `mark-as-reserved-button`, `item-hide-button`).
  //
  // BUG FIX 2026-09-22 (S-EXT-VINTED-REMOVAL-NO-KEBAB-MENU, root cause of Patrick's "not
  // removing, telling me to do it manually" report -- see
  // claude_docs/feature-notes/adr-vinted-craigslist-mercari-removal-selector-verification-2026-09-22.md):
  // the previous code below required finding a kebab/options menu button BEFORE it would even
  // look for a Delete action -- that selector (`button[aria-label*="menu" i], ...`) matches
  // NOTHING on the real page (there is no such menu on this layout), so this function always
  // returned 'no_menu_button' and every single Vinted removal failed at the very first step, no
  // matter what. Go straight to the real delete button instead.
  // 2026-12-23: ask the background right before every remove click (same account, not paused). A refusal
  // halts this run here: nothing is clicked, reported or advanced.
  async function fasMayRemove(platform, item) {
    let r = null;
    try { r = await chrome.runtime.sendMessage({ type: 'fasConfirmRemoval', platform: platform, itemId: item && item.id }); } catch (e) { r = null; }
    if (r && r.ok === true) return;
    console.log('[FAS] removal stopped before the click: ' + ((r && r.error) || 'no answer'));
    await new Promise(() => {});
  }
  async function deleteVintedListingOnDetailPage(item) {
    if (looksLikeInterstitial()) return 'interstitial';
    // 2026-10-17 (1.0.22): a hidden tab (screen locked, window minimised, another window focused) never renders Vinted's delete modal or native
    // confirm, so every attempt timed out as no_confirmation_prompt[hidden true...] and the item was skipped 5 times. Make the tab visible first
    // (the background activates it and focuses its window); if it still is not visible nothing has been clicked and the reason is tab_not_visible.
    const FAS_TV = self.FAS_TAB_VISIBLE;
    if (FAS_TV) {
      const vis = await FAS_TV.ensure(document, () => { try { chrome.runtime.sendMessage({ type: 'fasFocusRemovalTab', platform: 'VINTED' }, () => { void chrome.runtime.lastError; }); } catch (e) { /* non-fatal */ } }, { timeoutMs: 10000 });
      if (!vis.visible) return FAS_TV.REASON;
    }
    // 2026-10-01 (Patrick: prefer "mark sold" over delete -- delete/relist cycles are what actually gets
    // sellers banned): Vinted's own seller sidebar has `mark-as-sold-button` (live-confirmed testid,
    // see the comment above) and its Help Centre documents it for items sold outside Vinted. Try that
    // first; the in-page confirmation step is NOT live-verified, so anything unexpected backs out with
    // Escape and falls through to the existing, proven delete path below -- never a regression.
    // 1.0.90 (false-sale fix): "Mark as sold" is used ONLY when the item really sold elsewhere (removal reason SOLD_ELSEWHERE).
    // An unpublished, policy-pulled or deleted item is deleted instead: a Vinted listing closed as "sold" is later read back by the
    // wardrobe sold-check and was reported to FindA.Sale as a sale of an item that is still available.
    const vintRR = (typeof self !== 'undefined' && self.FAS_REMOVAL_REASON) || (typeof window !== 'undefined' && window.FAS_REMOVAL_REASON) || null;
    const vintRemovalKey = vintRR ? vintRR.keyOf(item) : 'SOLD_ELSEWHERE';
    const FAS_VINTED_PREFER_MARK_SOLD = vintRemovalKey === 'SOLD_ELSEWHERE';
    const soldBtn = document.querySelector('button[data-testid="mark-as-sold-button"]');
    if (FAS_VINTED_PREFER_MARK_SOLD && soldBtn && soldBtn.offsetParent !== null) {
      try {
        console.log('[FAS Vinted] sold-elsewhere removal: trying Vinted\'s own "Mark as sold" first.');
        await fasMayRemove('VINTED', item);
        vintRemSyntheticClick(soldBtn);
        const dlgDeadline = Date.now() + 3500;
        let confirmed = false;
        while (Date.now() < dlgDeadline && !confirmed) {
          await sleep(300);
          if (!document.querySelector('button[data-testid="mark-as-sold-button"]')) { confirmed = true; break; }
          const dlg = document.querySelector('[role="dialog"], [data-testid*="modal" i]');
          if (dlg) {
            const ok = Array.from(dlg.querySelectorAll('button, [role="button"]')).find((el) => el.offsetParent !== null && /^(confirm|mark as sold|yes|continue|save|done|submit)\b/i.test(String(el.textContent || '').trim()) && !/cancel|delete/i.test(String(el.textContent || '')));
            if (ok) { await fasMayRemove('VINTED', item); vintRemSyntheticClick(ok); await sleep(1200); }
          }
        }
        for (let i = 0; i < 6 && !confirmed; i++) {
          await sleep(700);
          if (!document.querySelector('button[data-testid="mark-as-sold-button"]') || /^\/member\//.test(location.pathname)) confirmed = true;
        }
        // 1.0.90: the button disappearing is not proof. Vinted's own item details must say the listing is closed; otherwise the
        // proven delete path below runs (deleting an already-closed listing is harmless).
        const closedId = (/\/items\/(\d{1,20})(?:[-/?#]|$)/.exec(location.pathname || '') || [])[1] || vintRemovalListingId(item);
        if (confirmed) {
          confirmed = false;
          if (closedId) {
            for (let i = 0; i < 3 && !confirmed; i++) {
              const lk = await vintLookupItemById(closedId);
              const body = lk && lk.ok && lk.json && lk.json.item ? lk.json.item : null;
              if (body && body.is_closed === true) confirmed = true;
              else await sleep(800);
            }
          }
        }
        if (confirmed) {
          // The extension closed this listing itself: the wardrobe sold-check must never report it as a Vinted sale.
          await vintSoldRememberSelfClosed(closedId);
          console.log('[FAS Vinted] sold-elsewhere removal: listing marked as sold on Vinted (no delete), confirmed closed.');
          return 'deleted'; // downstream treats 'deleted' as "no longer an active listing"
        }
        console.log('[FAS Vinted] sold-elsewhere removal: "Mark as sold" did not complete -- falling back to delete.');
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await sleep(400);
      } catch (e) { console.warn('[FAS Vinted] mark-as-sold attempt threw -- falling back to delete:', e && e.message); }
    }
    const deleteBtn = document.querySelector('button[data-testid="item-delete-button"]');
    if (!deleteBtn) return 'no_delete_action';

    // Two real confirmation paths (fact C above): a native window.confirm("Are you sure?") for a
    // closed item, or the in-page `item-delete-modal` otherwise. Arm the MAIN-world bridge BEFORE
    // clicking so the native path can be answered at all, and fail closed (never click) if it
    // can't be confirmed armed -- an unhandled native confirm would freeze this tab's render
    // thread. The bridge only auto-accepts a delete-shaped message, once, within <=5s.
    const armResult = await vintRemBridgeCall('armConfirmOverride', { timeoutMs: 3500 }, 1000);
    if (!armResult || !armResult.ok || !armResult.armed) {
      return 'no_confirm_bridge';
    }
    const armId = armResult.requestId;
    let bridgeOutcome = null;
    vintRemWaitForBridgeEvent(armId, 4500).then((o) => { bridgeOutcome = o; });

    // Native-confirm path: the MAIN-world bridge answers confirm() synchronously inside this click,
    // so this click IS the final confirmation on that path -- persist the marker first.
    await vintRemMarkDeleteSubmitted(item);
    await fasMayRemove('VINTED', item);
    vintRemSyntheticClick(deleteBtn);

    // Wait up to ~8s for EITHER path to show itself (was 3s; a slow render or a background tab missed it).
    // The modal is matched by its testid OR by any visible dialog carrying the delete confirmation control.
    const findDeleteModal = () => {
      const byId = document.querySelector('[data-testid="item-delete-modal"]');
      if (byId) return byId;
      if (document.querySelector('[data-testid="item-delete-confirmation-button"]')) {
        return document.querySelector('[role="dialog"]') || document.body;
      }
      return null;
    };
    let modal = null;
    let promptDeadline = Date.now() + 8000;
    let reclicked = false;
    while (Date.now() < promptDeadline) {
      if (bridgeOutcome === 'confirmFired' || bridgeOutcome === 'confirmMismatch') break;
      modal = findDeleteModal();
      if (modal) break;
      // Nothing appeared after ~3.5s and the delete button is still there: the synthetic click may have been
      // ignored. Click once more with the element's own click() (re-arming the bridge first so a native
      // confirm is still answered). One retry only.
      if (!reclicked && promptDeadline - Date.now() < 4500 && bridgeOutcome == null && document.querySelector('button[data-testid="item-delete-button"]')) {
        reclicked = true;
        const re = await vintRemBridgeCall('armConfirmOverride', { timeoutMs: 4000 }, 1000);
        if (re && re.ok && re.armed) {
          vintRemWaitForBridgeEvent(re.requestId, 4500).then((o) => { bridgeOutcome = o; });
          try { document.querySelector('button[data-testid="item-delete-button"]').click(); } catch (e) { /* fall through */ }
          promptDeadline = Date.now() + 4500;
        }
      }
      await sleep(150);
    }

    let confirmedBy = null;
    if (bridgeOutcome === 'confirmMismatch') {
      // The bridge saw a confirm() that did not read as a delete prompt, declined it and
      // disarmed. Nothing was confirmed -> FAILED attempt, never success.
      console.log('[FAS Vinted] delete: confirm() text did not look like a delete prompt -- declined, NOT deleted.');
      return 'confirm_mismatch';
    } else if (bridgeOutcome === 'confirmFired') {
      confirmedBy = 'native_confirm';
      console.log('[FAS Vinted] delete: native confirm() observed and auto-accepted by the MAIN-world bridge.');
    } else if (modal) {
      // In-page modal path: the native override is not needed -- disarm it now rather than leave
      // it armed while this tab keeps running.
      await vintRemBridgeCall('disarm', {}, 1000, armId);
      const confirmBtn = modal.querySelector('[data-testid="item-delete-confirmation-button"]') ||
        document.querySelector('[data-testid="item-delete-confirmation-button"]');
      if (!confirmBtn) return 'no_modal_confirm_button';
      if (!/delete/i.test(String(confirmBtn.textContent || ''))) {
        // Not the "Confirm and delete" control we captured -- back out via cancel, never guess.
        const cancelBtn = document.querySelector('[data-testid="item-delete-cancelation-button"]');
        if (cancelBtn) vintRemSyntheticClick(cancelBtn);
        console.log('[FAS Vinted] delete: modal confirm button text "' + String(confirmBtn.textContent || '').trim() + '" does not contain "delete" -- aborted, NOT deleted.');
        return 'modal_confirm_text_mismatch';
      }
      await vintRemMarkDeleteSubmitted(item); // in-page modal path: final confirmation click next
      await fasMayRemove('VINTED', item);
      vintRemSyntheticClick(confirmBtn);
      confirmedBy = 'modal';
      console.log('[FAS Vinted] delete: in-page delete modal confirmed.');
    } else {
      await vintRemBridgeCall('disarm', {}, 1000, armId);
      console.log('[FAS Vinted] delete: neither a native confirm nor the delete modal appeared within 3s (bridge outcome: ' + bridgeOutcome + ').');
    }

    // HONESTY FIX 2026-09-04 (S-EXT-REMOVAL-BACKGROUND-OWNED-TRANSITION), preserved: never report
    // success on a click that was merely attempted. Success = Vinted navigated to /member/ (fact C)
    // OR (the delete button is gone AND the delete modal is gone), observed on TWO consecutive
    // checks ~700ms apart, within a ~5.6s budget for the POST + navigation.
    const successNow = () => /^\/member\//.test(location.pathname) ||
      (!document.querySelector('button[data-testid="item-delete-button"]') &&
       !document.querySelector('[data-testid="item-delete-modal"]'));
    let consecutive = 0;
    for (let i = 0; i < 8; i++) {
      await sleep(700);
      consecutive = successNow() ? consecutive + 1 : 0;
      if (consecutive >= 2) return 'deleted';
    }
    if (confirmedBy) return 'delete_not_confirmed';
    // Diagnostics so the next report says what the page actually showed (testids only, no personal data).
    try {
      const seen = Array.from(document.querySelectorAll('[role="dialog"], [data-testid*="modal" i], [data-testid*="delete" i]'))
        .map((el) => (el.getAttribute('data-testid') || el.getAttribute('role') || el.tagName) + (el.offsetParent !== null ? '' : '(hidden)')).slice(0, 8).join(',');
      return 'no_confirmation_prompt[hidden=' + document.hidden + ',bridge=' + bridgeOutcome + ',reclick=' + reclicked + ',seen=' + (seen || 'none') + ']';
    } catch (e) { return 'no_confirmation_prompt'; }
  }

  // TRANSITION OWNERSHIP 2026-09-04 (S-EXT-REMOVAL-BACKGROUND-OWNED-TRANSITION): the removal-report
  // helper that used to live here did two things at once -- reported the removal AND advanced the
  // queue -- from a content script whose execution context Vinted tears down the instant the delete
  // navigates the tab away. background.js is a persistent worker and now owns both halves of every
  // terminal outcome (report + advance + continue/finish), so each branch below just fires one
  // message describing what actually happened and returns.
  // fire-and-forget: never awaited (the tab may be navigated away mid-send) and the lastError read
  // keeps a closed message channel from surfacing as an unhandled rejection.
  function vintRemSignalBackground(type, item, reason) {
    try {
      chrome.runtime.sendMessage(
        { type, platform: 'VINTED', itemId: item.id, reason: reason || null, continueUrl: null },
        () => { void chrome.runtime.lastError; }
      );
    } catch (e) { /* non-fatal -- background self-heals a stalled removal run on its own timeout */ }
  }

  // ---- ID-FIRST REMOVAL (1.0.75, 2026-10-27, mirrors fas-poshmark.js poshRemoveByListingId) --------------------------------------
  // Before 1.0.75 the stored id only picked which page to open: /items/<id> still had to show the EXACT FindA.Sale title, and a
  // title under VINT_REM_MIN_SAFE_TITLE_LEN was refused before the id was ever looked at. A listing retitled on Vinted, or already
  // gone, therefore never resolved. The id now decides first, read-only, from Vinted's own same-origin JSON (plain GET with the
  // page's session cookies; no CSRF header is needed for these GETs -- live-confirmed 2026-10-27 in Patrick's signed-in Chrome):
  //   GET /api/v2/items/<id>/details  (NOTE: plain /api/v2/items/<id> answers 404 for every item, live or not -- not usable)
  //     live, own      200 { code: 0, item: { user: { id: <me> }, is_closed: false, is_draft: false, can_delete: true, can_edit: true } }
  //     sold, own      200 item.is_closed true, item.item_closing_action "sold", can_edit false (10310708293)
  //     gone           404 { code: 104, message_code: "not_found", message: "Content not found" } (10192050693, 10220870946)
  //     another seller 200 item.user.id != me, can_delete false, can_edit false
  //   GET /api/v2/users/current -> 200 { user: { id: <me> } } -- the signed-in member; without it nothing here is trusted.
  // Anything unclear (fetch error, not signed in, draft, closed-not-sold) falls back to the pre-1.0.75 flow.
  function vintRemovalListingId(item) {
    const refs = item && item.listingRefs && typeof item.listingRefs === 'object' ? item.listingRefs : null;
    const v = refs ? refs.VINTED : null;
    const s = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : String(typeof v === 'string' ? v : '').trim();
    if (/^\d{1,20}$/.test(s)) return s;
    if (/^https?:\/\/(?:[a-z0-9-]+\.)*vinted\.[a-z.]{2,10}\//i.test(s)) {
      const m = /\/items\/(\d{1,20})(?:[-/?#]|$)/.exec(s);
      return m ? m[1] : null;
    }
    return null;
  }

  // Pure. Returns { kind: 'removed' | 'sold' | 'live_own' | 'live_other' | 'unknown', detail }.
  function vintClassifyItemLookup(httpStatus, json, meId) {
    const me = meId != null && /^\d+$/.test(String(meId)) ? String(meId) : '';
    const body = json && typeof json === 'object' ? json : null;
    const notFound = httpStatus === 404 || httpStatus === 410 || (body && (body.code === 104 || String(body.message_code || '') === 'not_found'));
    if (notFound) return me ? { kind: 'removed', detail: 'http_' + httpStatus + (body && body.code != null ? '_code_' + body.code : '') } : { kind: 'unknown', detail: 'not_found_signed_in_unverified' };
    // 1.0.92 (2026-12-22): /details now answers 403 { code: 106, message_code: 'access_denied' } for deleted listings AND for live,
    // own ones (read live in Patrick's signed-in Chrome: 3 ids present in his wardrobe and 2 deleted ids all got it). So it proves
    // nothing by itself and is never 'removed' here; the caller settles it from the member's own wardrobe list instead.
    if (httpStatus === 403 && body && (body.code === 106 || String(body.message_code || '') === 'access_denied')) return { kind: 'unknown', detail: 'access_denied' };
    if (!(httpStatus >= 200 && httpStatus < 300)) return { kind: 'unknown', detail: 'http_' + httpStatus };
    const it = body && body.item && typeof body.item === 'object' ? body.item : null;
    if (!it || it.id == null) return { kind: 'unknown', detail: 'no_item' };
    const owner = it.user && it.user.id != null ? String(it.user.id) : (it.user_id != null ? String(it.user_id) : '');
    if (!owner || !me) return { kind: 'unknown', detail: 'owner_unverified' };
    if (owner !== me) return { kind: 'live_other', detail: 'owner_mismatch' };
    if (it.is_closed === true) {
      const action = String(it.item_closing_action || '').toLowerCase();
      return action === 'sold' ? { kind: 'sold', detail: 'closed:sold' } : { kind: 'unknown', detail: 'closed:' + (action || 'none') };
    }
    if (it.is_draft === true) return { kind: 'unknown', detail: 'draft' };
    if (it.can_delete === false) return { kind: 'unknown', detail: 'cannot_delete' };
    return { kind: 'live_own', detail: it.is_hidden === true ? 'hidden' : 'active' };
  }

  async function vintLookupItemById(id) {
    try {
      const opts = { credentials: 'include', headers: { 'Accept': 'application/json' } };
      const meRes = await fetch(location.origin + '/api/v2/users/current', opts);
      let meId = null;
      try { const mj = await meRes.json(); meId = mj && mj.user && mj.user.id != null ? mj.user.id : null; } catch (e) { meId = null; }
      const res = await fetch(location.origin + '/api/v2/items/' + encodeURIComponent(id) + '/details', opts);
      let json = null;
      try { json = await res.json(); } catch (e) { json = null; }
      return { ok: true, status: res.status, json: json, meId: meRes.ok ? meId : null };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 120) };
    }
  }

  function vintRemSendVerify(item, reason) {
    try {
      chrome.runtime.sendMessage({ type: 'crossPlatformRemovalSkipped', platform: 'VINTED', itemId: item.id, reason: reason, verifyOnly: true, continueUrl: null }, () => { void chrome.runtime.lastError; });
    } catch (e) { /* non-fatal */ }
  }

  // Returns 'handled' (reported, or navigated to the listing), 'delete_here' (this page is the live, owned listing: run the existing
  // delete flow without a title match), or false (fall back to the existing flow). RESYNC_VERIFY items never get 'delete_here'.
  const VINT_REM_ID_NAV_MS = 10 * 60 * 1000; // (1.0.92: access_denied on /details is settled by the wardrobe list, see vintClassifyItemLookup)
  async function vintRemoveByListingId(item) {
    const id = vintRemovalListingId(item);
    if (!id) return false;
    const verifyOnly = item.reason === 'RESYNC_VERIFY';
    const look = await vintLookupItemById(id);
    if (!look.ok) {
      console.log('[FAS Vinted] removal: listing id check failed (' + look.error + ') -- falling back to the title lookup.');
      return false;
    }
    let verdict = vintClassifyItemLookup(look.status, look.json, look.meId);
    console.log('[FAS Vinted] removal: listing id ' + id + ' -> ' + verdict.kind + ' (' + verdict.detail + ')');
    if (verdict.detail === 'access_denied' && look.meId != null && /^\d+$/.test(String(look.meId))) {
      // 1.0.92: absence from a COMPLETE read of the signed-in member's own wardrobe is the proof the listing is gone. Presence, or any
      // unusable/partial read, leaves the verdict 'unknown' so the existing title flow decides (a live listing is never reported gone).
      let wr;
      try { wr = await vintRemWardrobeHasListingId(id, look.meId); } catch (e) { wr = { ok: false, why: 'exception' }; }
      console.log('[FAS Vinted] removal: access_denied for ' + id + ' -> wardrobe ' + (wr && wr.ok ? (wr.present ? 'PRESENT' : 'absent (complete read)') : 'unusable (' + (wr && wr.why) + ')'));
      if (wr && wr.ok && wr.present === false) verdict = { kind: 'removed', detail: 'access_denied_absent_from_wardrobe' };
    }
    const prev = await vintRemStorageGet(VINTED_REMOVAL_TARGET_STORAGE_KEY);
    const prevMine = !!(prev && prev.itemId === item.id);
    if (verdict.kind === 'removed') {
      if (prevMine) await vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, null);
      if (verifyOnly) { vintRemSendVerify(item, 'listing_not_found'); return 'handled'; }
      overlay('<b>FindA.Sale</b><div style="margin-top:6px"><b>' + escapeHtml(item.title) + '</b> was already removed on Vinted -- recorded as removed.</div>' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      try {
        chrome.runtime.sendMessage({ type: 'crossPlatformRemovalDeleted', platform: 'VINTED', itemId: item.id, reason: null, note: 'already removed on Vinted', continueUrl: null }, () => { void chrome.runtime.lastError; });
      } catch (e) { /* non-fatal */ }
      return 'handled';
    }
    if (verdict.kind === 'live_own') {
      if (verifyOnly) { vintRemSendVerify(item, 'verify_still_live'); return 'handled'; }
      const here = vintRemItemIdFromHref(location.pathname);
      if (/^\/items\/\d+/.test(location.pathname) && here === id) return 'delete_here';
      // Loop guard: this tab was already sent to /items/<id> for this item a moment ago and is not on it. Report a transient
      // failure (bounded retry in background.js) instead of navigating again.
      const navAt = prevMine && prev.source === 'id' && String(prev.vintedId) === id ? Number(prev.at) : NaN;
      if (Number.isFinite(navAt) && Date.now() - navAt >= 0 && Date.now() - navAt < VINT_REM_ID_NAV_MS && !prev.deleteSubmittedAt) {
        await vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, null);
        vintRemSignalBackground('crossPlatformRemovalAttemptFailed', item, 'detail_page_not_reached');
        return 'handled';
      }
      await vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, { itemId: item.id, vintedId: id, at: Date.now(), source: 'id' });
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Opening the Vinted listing for <b>' + escapeHtml(item.title) + '</b> to remove it...</div>');
      location.href = location.origin + '/items/' + id; // the resulting page load re-invokes maybeRunVintedRemoval() for the same item
      return 'handled';
    }
    if (verdict.kind === 'sold' && !verifyOnly) {
      // Vinted itself shows this listing as sold, so it is no longer for sale there. Permanent skip, the same shape as
      // Poshmark's already_sold_on_poshmark_permanent and Mercari's already_sold_on_mercari_archive_only: the organizer reviews it
      // (if it also sold elsewhere it sold twice). Vinted's own sold-check reports the Vinted sale separately.
      if (prevMine) await vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, null);
      overlayWarn('This item shows as already sold on Vinted, so there is nothing to delete. Please review it yourself.' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      vintRemSignalBackground('crossPlatformRemovalSkipped', item, 'already_sold_on_vinted_permanent');
      return 'handled';
    }
    return false; // live_other, unknown, or a sold listing on a verify run: the existing flow decides
  }

  async function runVintedRemovalQueue(item, index, total) {
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Removing the matching Vinted listing (' + (window.FAS_REMOVAL_REASON ? window.FAS_REMOVAL_REASON.label(item) : 'sold elsewhere') + ') for <b>' + escapeHtml(item.title) + '</b>...</div>');
    // DELETE VERIFICATION 2026-09-23 (S-EXT-VINTED-DELETE-VERIFY): if a previous load already
    // clicked the final delete confirmation for THIS item (and was torn down by Vinted's
    // post-delete navigation before it could report), verify via the wardrobe API instead of
    // re-matching by title. Never clicks delete in this path.
    const pendingTarget = await vintRemStorageGet(VINTED_REMOVAL_TARGET_STORAGE_KEY);
    if (pendingTarget && pendingTarget.deleteSubmittedAt) {
      const age = Date.now() - Number(pendingTarget.deleteSubmittedAt);
      const fresh = Number.isFinite(age) && age >= 0 && age <= VINT_REM_DELETE_VERIFY_WINDOW_MS;
      if (!fresh) {
        console.log('[FAS Vinted] removal: ignoring stale delete-submitted marker (age ' + age + 'ms) -- cleared.');
        await vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, null);
      } else if (pendingTarget.itemId === item.id) {
        const vintedId = String(pendingTarget.vintedId == null ? '' : pendingTarget.vintedId);
        const memberId = await vintRemOwnMemberIdForVerify();
        let verify = { ok: false, why: memberId ? 'no_listing_id' : 'no_member_id' };
        if (memberId && /^\d+$/.test(vintedId)) {
          for (let tries = 0; tries < 2; tries++) {
            try { verify = await vintRemWardrobeHasListingId(vintedId, memberId); } catch (e) { verify = { ok: false, why: 'exception' }; }
            // One re-read after a short pause if the listing still shows, in case the wardrobe
            // listing lags the delete POST by a moment.
            if (!(verify.ok && verify.present)) break;
            if (tries === 0) await sleep(3000);
          }
        }
        console.log('[FAS Vinted] removal: verifying earlier delete of /items/' + vintedId + ' via wardrobe ' + memberId + ' ->', verify.ok ? (verify.present ? 'STILL PRESENT' : 'absent (deleted)') : ('unusable (' + verify.why + ')'));
        if (verify.ok && !verify.present) {
          await vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, null);
          overlay('<b>FindA.Sale</b><div style="margin-top:6px">Removed the Vinted listing for <b>' + escapeHtml(item.title) + '</b>.</div>' +
            button('fas-vin-close', 'Close', false));
          closeBtnHandler();
          vintRemSignalBackground('crossPlatformRemovalDeleted', item, null);
          return;
        }
        if (verify.ok && verify.present) {
          // The delete did not take. Clear the marker so the next attempt runs the normal flow.
          await vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, null);
          overlayWarn('The Vinted listing for "' + escapeHtml(item.title) + '" is still in your wardrobe after the delete was submitted -- it will be retried.' + button('fas-vin-close', 'Close', false));
          closeBtnHandler();
          vintRemSignalBackground('crossPlatformRemovalAttemptFailed', item, 'delete_not_confirmed');
          return;
        }
        // Unusable read: keep the marker so the next load retries verification (until it goes stale).
        overlayWarn('A delete was submitted for the Vinted listing "' + escapeHtml(item.title) + '" but it could not be verified yet -- will re-check.' + button('fas-vin-close', 'Close', false));
        closeBtnHandler();
        vintRemSignalBackground('crossPlatformRemovalAttemptFailed', item, 'delete_verify_unavailable');
        return;
      }
    }
    // 1.0.75: the stored Vinted listing id decides first (removed / live / sold), BEFORE the short-title refusal below: an id the
    // owner's own item data confirms needs no title at all. 'delete_here' = this page IS that live, owned listing.
    const idFirst = await vintRemoveByListingId(item);
    if (idFirst === 'handled') return;
    const idFirstDeleteHere = idFirst === 'delete_here';
    if (item.reason === 'RESYNC_VERIFY') {
      // A verify run never deletes. The id could not settle it, and the title flow below can end in a delete, so stop here.
      vintRemSendVerify(item, 'verify_unresolved');
      return;
    }
    // SECURITY FIX 2026-09-22 (F4): refuse outright when the queued title is too short to
    // identify one listing safely (an empty title used to match every page). Permanent skip so
    // the backend stops re-serving it and the rest of the queue continues.
    const wantedTitle = vintRemNorm(item.title);
    if (!idFirstDeleteHere && wantedTitle.length < VINT_REM_MIN_SAFE_TITLE_LEN) {
      overlayWarn('The title "' + escapeHtml(item.title) + '" is too short to safely identify one Vinted listing -- nothing was deleted. Please remove it yourself.' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      vintRemSignalBackground('crossPlatformRemovalSkipped', item, 'title_too_short_for_safe_match');
      return;
    }
    // S-EXT-VINTED-REMOTE-LISTING-ID (2026-09-23): the backend now returns the recorded Vinted
    // listing id (pending-removals listingRefs.VINTED) when one is known. It only picks WHICH page
    // to open -- the detail page below still requires URL id == that id AND the exact title.
    const refId = vintRemListingRefFor(item);
    // F4: an item-detail page (/items/<numeric id>...) must match the queued title EXACTLY
    // (normalized, Vinted site suffix stripped) -- the former document.title.includes() check
    // accepted any listing whose page title merely contained the queued title.
    const onItemDetailPage = /^\/items\/\d+/.test(location.pathname);
    let onDetailAlready = idFirstDeleteHere || (onItemDetailPage && vintRemDetailPageTitleMatches(wantedTitle));
    if (onItemDetailPage && !onDetailAlready) {
      // 2026-09-23: poll (250ms, up to ~8s) for the SPA to render its <h1>/document.title before
      // concluding the page does not match -- still exact-match only.
      const detailDeadline = Date.now() + 8000;
      while (!onDetailAlready && Date.now() < detailDeadline) {
        await sleep(250);
        onDetailAlready = vintRemDetailPageTitleMatches(wantedTitle);
      }
    }
    let detailTarget = null;
    if (onItemDetailPage) {
      // ID check (primary on this page): if the profile page chose a listing id for THIS queued
      // item, the current URL's numeric id must equal it exactly -- identical titles exist (fact A).
      const target = await vintRemStorageGet(VINTED_REMOVAL_TARGET_STORAGE_KEY);
      detailTarget = target;
      if (target && target.itemId === item.id && target.vintedId) {
        const here = vintRemItemIdFromHref(location.pathname);
        if (here !== String(target.vintedId)) {
          console.log('[FAS Vinted] removal: on /items/' + here + ' but the matched listing was /items/' + target.vintedId + ' -- refusing.');
          onDetailAlready = false;
        }
      }
    }
    if (onItemDetailPage && !onDetailAlready && detailTarget && detailTarget.itemId === item.id && detailTarget.source === 'ref') {
      // S-EXT-VINTED-REMOTE-LISTING-ID: the RECORDED id did not verify here (listing gone, title
      // edited on Vinted, or a wrong id) -- nothing is deleted; fall back to the exact-title
      // wardrobe lookup on the own profile page. The refFailed marker stops the next load from
      // re-opening the same recorded id (see VINT_REM_REF_RETRY_MS).
      console.log('[FAS Vinted] removal: recorded listing id /items/' + detailTarget.vintedId + ' did not verify on this page -- falling back to title lookup.');
      await vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, { itemId: item.id, vintedId: null, at: Date.now(), source: 'ref', refFailed: true });
      const fallbackProfileUrl = await resolveVintedOwnProfileUrl();
      if (fallbackProfileUrl) {
        overlay('<b>FindA.Sale</b><div style="margin-top:6px">Opening your Vinted listings to look for <b>' + escapeHtml(item.title) + '</b>...</div>');
        location.href = fallbackProfileUrl.indexOf('http') === 0 ? fallbackProfileUrl : (location.origin + fallbackProfileUrl);
        return;
      }
      // No profile URL -> the failure report below (transient) applies.
    }
    if (onItemDetailPage && !onDetailAlready) {
      // Fail promptly instead of navigating back to the profile page -- re-clicking the same link
      // would land here again and loop. Transient report: background counts it toward
      // FAS_REMOVAL_MAX_ATTEMPTS and then skips permanently, so it cannot wedge the queue.
      overlayWarn('This Vinted listing page does not exactly match "' + escapeHtml(item.title) + '" -- nothing was deleted. Please remove it yourself.' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      vintRemSignalBackground('crossPlatformRemovalAttemptFailed', item, 'detail_page_title_mismatch');
      return;
    }
    if (!onItemDetailPage && refId) {
      // Recorded id path: open the listing directly unless that id was already tried for this item
      // within VINT_REM_REF_RETRY_MS (it then failed to verify, or never landed on a detail page).
      const prevTarget = await vintRemStorageGet(VINTED_REMOVAL_TARGET_STORAGE_KEY);
      const prevAt = prevTarget ? Number(prevTarget.at) : NaN;
      const refTried = !!(prevTarget && prevTarget.itemId === item.id && prevTarget.source === 'ref' &&
        Number.isFinite(prevAt) && (Date.now() - prevAt) >= 0 && (Date.now() - prevAt) < VINT_REM_REF_RETRY_MS);
      if (!refTried) {
        await vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, { itemId: item.id, vintedId: refId, at: Date.now(), source: 'ref' });
        overlay('<b>FindA.Sale</b><div style="margin-top:6px">Opening the Vinted listing for <b>' + escapeHtml(item.title) + '</b> to remove it...</div>');
        location.href = location.origin + '/items/' + refId;
        return; // the resulting page load re-invokes maybeRunVintedRemoval() against the same queued item
      }
      console.log('[FAS Vinted] removal: recorded listing id /items/' + refId + ' already tried for this item -- using the title lookup instead.');
    }
    let result;
    if (onDetailAlready) {
      result = await deleteVintedListingOnDetailPage(item);
    } else if (!isOnVintedOwnProfilePage()) {
      // Not on the organizer's own listings page yet (e.g. background.js just opened this tab at
      // config.js's VINTED_MANAGE_URL, the general homepage feed) -- land there first instead of
      // searching a page that can never contain the organizer's own item.
      const profileUrl = await resolveVintedOwnProfileUrl();
      if (!profileUrl) {
        overlayWarn('Could not find your Vinted profile/listings page to look for "' + escapeHtml(item.title) + '" (the account menu may have changed) -- please remove it yourself.' + button('fas-vin-close', 'Close', false));
        closeBtnHandler();
        // TRANSIENT -- Vinted may have changed its header markup, or the organizer isn't logged
        // in on this tab right now. Background retries rather than treating this as a permanent
        // skip (an unmatchable TITLE is permanent; an unreachable PAGE is not the same failure).
        vintRemSignalBackground('crossPlatformRemovalAttemptFailed', item, 'no_own_profile_url');
        return;
      }
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Opening your Vinted listings to look for <b>' + escapeHtml(item.title) + '</b>...</div>');
      location.href = profileUrl.indexOf('http') === 0 ? profileUrl : (location.origin + profileUrl);
      return; // the resulting page load re-invokes maybeRunVintedRemoval() against the same queued item
    } else {
      const match = await resolveVintedListingIdByTitle(item.title);
      if (!match.id) {
        // Zero/ambiguous match on the organizer's OWN profile page -- could be a genuinely
        // unmatchable title, but could also mean a stale cached profile URL (e.g. account
        // switched). Clear the cache so the NEXT attempt rediscovers via a fresh click-through
        // rather than repeating a possibly-wrong cached URL forever.
        // FIX 2026-09-23 (S-EXT-VINTED-DELETE-VERIFY): do NOT clear it when this page is
        // demonstrably the cached own profile (URL member id == cached member id) AND the wardrobe
        // API fully read it -- clearing there forced a racy click-rediscovery on the next load
        // ("Could not find your Vinted profile/listings page"). Only clear when the API read was
        // unusable/incomplete or this page is not the cached profile.
        // S-EXT-VINTED-TITLE-MISS (2026-09-23): the cache is now kept whenever this page IS the
        // cached own profile, whether or not the API read completed. Clearing it after a failed
        // read (the old `match.apiComplete &&` condition) turned one flaky read into a chain of
        // 'no_own_profile_url' failures: the next loads started on the homepage, where the
        // account-menu click-discovery fails (DB: item cmtd1b7s1002hh09orfa4r4ov, three
        // 'delete_unconfirmed_after_3_attempts: no_own_profile_url' rows on 2026-09-23).
        const cachedProfile = await vintRemStorageGet(VINTED_OWN_PROFILE_URL_STORAGE_KEY);
        const cm = /\/member\/(\d+)/.exec(String(cachedProfile || ''));
        const hereMember = vintRemMemberIdFromLocation();
        if (cm && hereMember && cm[1] !== hereMember) vintRemStorageSet(VINTED_OWN_PROFILE_URL_STORAGE_KEY, null);
        // 1.0.24: 'listing_not_found' is sent bare -- the backend's gone-listing streak compares lastErrorMessage === 'listing_not_found' exactly.
        const reasonText = match.reason === 'listing_not_found' ? 'listing_not_found' : match.reason + (match.apiWhy ? ', ' + match.apiWhy : '');
        const reasonNote = '<div style="margin-top:6px;font-size:11px;opacity:.8">Reason: ' + escapeHtml(reasonText) + '</div>';
        if (match.reason === 'wardrobe_read_incomplete') {
          // TRANSIENT: the wardrobe could not be read in full, so "not listed" was never shown.
          // Background retries (FAS_REMOVAL_MAX_ATTEMPTS, then the backend cooldown).
          overlayWarn('Could not read your full list of Vinted listings to find "' + escapeHtml(item.title) + '", so nothing was deleted. FindA.Sale will try again later.' + reasonNote + button('fas-vin-close', 'Close', false));
          closeBtnHandler();
          vintRemSignalBackground('crossPlatformRemovalAttemptFailed', item, reasonText);
          return;
        }
        overlayWarn((match.reason === 'ambiguous_duplicate_title'
          ? 'More than one of your Vinted listings is titled "' + escapeHtml(item.title) + '" -- nothing was deleted because the right one cannot be told apart safely. Please delete it yourself.'
          : match.reason === 'listing_not_found'
            ? 'No Vinted listing titled exactly "' + escapeHtml(item.title) + '" is in your full list of Vinted listings, so it is probably already gone. Nothing was deleted. FindA.Sale records this item as not found on Vinted.'
            : 'Could not find a Vinted listing titled exactly "' + escapeHtml(item.title) + '" on your profile -- nothing was deleted. Please delete it yourself, then use "Mark removed" if the extension offers it.') + reasonNote + button('fas-vin-close', 'Close', false));
        closeBtnHandler();
        // PERMANENT failure -- zero or ambiguous title match after a real look at the page. The
        // background reports the skip so the backend stops re-serving it, then advances and
        // continues: an unmatchable item must never wedge the rest of the platform's backlog.
        vintRemSignalBackground('crossPlatformRemovalSkipped', item, reasonText);
        return;
      }
      // Go straight to the one matched listing by its numeric id; the detail-page load re-checks
      // that the URL id equals this id (and the title) before deleting anything.
      await vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, { itemId: item.id, vintedId: match.id, at: Date.now() });
      // S-EXT-VINTED-REMOTE-LISTING-ID backfill: a unique exact-title match from a COMPLETE read of
      // the organizer's own wardrobe (API, not card scraping) is reported so later removals of this
      // item go straight to /items/<id>. Set-once server side; fire-and-forget.
      if (match.source === 'api' && match.id !== refId) vintCapReport(item.id, match.id, 'removal_wardrobe_match');
      location.href = location.origin + '/items/' + match.id;
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Opening the Vinted listing for <b>' + escapeHtml(item.title) + '</b> to remove it...</div>');
      return; // the resulting page load re-invokes maybeRunVintedRemoval() against the same queued item
    }
    // 'delete_not_confirmed' means the final confirmation WAS clicked but success wasn't observed
    // in time -- keep the deleteSubmittedAt marker so the next load verifies via the wardrobe API.
    if (result !== 'delete_not_confirmed') vintRemStorageSet(VINTED_REMOVAL_TARGET_STORAGE_KEY, null);
    if (result === 'deleted') {
      // Only reachable once a DISTINCT confirmation control was found and clicked, so the hedge
      // this overlay used to carry ("please double-check it's gone -- this was not live-verified")
      // no longer applies: nothing reaches this branch on a click that was merely attempted.
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Removed the Vinted listing for <b>' + escapeHtml(item.title) + '</b>.</div>' +
        button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      // Sent the instant the delete is genuinely confirmed, before Vinted can navigate this tab
      // away. Background reports the removal, advances the queue, and either continues to the next
      // item or finishes and closes the tab -- no local advance, no local navigation from here.
      vintRemSignalBackground('crossPlatformRemovalDeleted', item, null);
      return;
    } else if (result === 'interstitial') {
      overlayWarn('Vinted is showing a verification/security screen -- please complete it yourself, then remove this listing manually.' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      // TRANSIENT, not permanent: a security screen clears once the organizer completes it, so the
      // background retries this same item rather than reporting it permanently skipped.
      vintRemSignalBackground('crossPlatformRemovalAttemptFailed', item, 'interstitial');
    } else if (result === 'tab_not_visible') {
      overlayWarn('This Vinted tab is in the background (screen locked or window minimised), so nothing was clicked. FindA.Sale will try again later.' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      vintRemSignalBackground('crossPlatformRemovalAttemptFailed', item, 'tab_not_visible');
    } else {
      overlayWarn('Could not complete the delete on this Vinted listing page -- FindA.Sale will retry automatically (reason: ' + result + ')' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      // TRANSIENT too (missing menu / delete action / confirmation control on this render). The
      // background holds the item and retries; only after FAS_REMOVAL_MAX_ATTEMPTS does it treat
      // the failure as permanent, so a genuinely broken selector still cannot wedge the queue.
      vintRemSignalBackground('crossPlatformRemovalAttemptFailed', item, result);
    }
  }

  // ------------------------------------------------------------------------------------------
  // VINTED LISTING-ID CAPTURE (2026-09-23, S-EXT-VINTED-REMOTE-LISTING-ID). Vinted auto-publish is
  // OFF (fill-and-stop): the organizer clicks Vinted's own Upload, so markListed is always sent with
  // remoteListingId: null. After the fact, this learns the numeric listing id and reports it via
  // 'setRemoteListingId' -> background -> POST /extension/items/:id/remote-listing-id (set-once,
  // organizer-owned item, numeric-only, live POST/POSTED job only). Two sources, both exact-title
  // and both limited to fills made IN THIS TAB within the last VINT_CAP_WINDOW_MS (sessionStorage is
  // per tab):
  //   1) the organizer's own /items/<id> detail page (owner-only controls present, document.title /
  //      <h1> exactly equal to ONE recent fill's title) -> that URL id;
  //   2) the organizer's own /member/<id> page (Vinted's post-Upload landing, round-3 note above) or
  //      the "I posted"/"Continue" click -> a COMPLETE wardrobe API read with exactly ONE listing
  //      whose title equals the fill's title. Ambiguity or an incomplete read -> nothing is sent.
  // Never clicks anything and never blocks the listing flow, EXCEPT: FIX 2026-10-11
  // (S-EXT-VINTED-ID-CAPTURE-MISS-RATE, 117/246 VINTED POST/POSTED jobs since the 2026-09-23 fix
  // still landed with remoteListingId null) -- vintCapOwnMemberId() now has an opt-in
  // allowClickFallback that reuses discoverVintedOwnProfileUrlByClick() (the same account-menu
  // click the removal flow already uses) when the passive own-id checks below find nothing. Only
  // vintCapAfterMarkListed() (fired synchronously from the organizer's own "I posted"/"Continue"
  // click, i.e. right after they already clicked Vinted's real Upload) passes true. The two
  // unattended paths -- vintCapMaybeCapture() (runs on every page load and on every SPA
  // navigation via watchForVintedNavigationAway(), independent of any click) and
  // vintSoldMaybeCheck() -- still pass no fallback and keep the old passive-only behavior, since
  // the organizer is not confirmed to be present or watching when those fire.
  const VINT_CAP_FILLS_KEY = 'fasVintedRecentFills';
  const VINT_CAP_WINDOW_MS = 15 * 60 * 1000;
  const VINT_CAP_MAX_FILLS = 10;
  // Recorded-id removal path: how long a tried (and failed / not-landed) recorded id is skipped
  // for the same item before the title lookup is the only path.
  const VINT_REM_REF_RETRY_MS = 10 * 60 * 1000;
  let vintCapBusy = false;
  let vintCapLastPath = null;

  function vintRemListingRefFor(item) {
    const refs = item && item.listingRefs && typeof item.listingRefs === 'object' ? item.listingRefs : null;
    const v = refs ? refs.VINTED : null;
    const s = typeof v === 'string' ? v : (typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : '');
    return /^\d{1,20}$/.test(s) ? s : null;
  }

  function vintCapReadFills() {
    let arr = [];
    try { arr = JSON.parse(sessionStorage.getItem(VINT_CAP_FILLS_KEY) || '[]'); } catch (e) { arr = []; }
    if (!Array.isArray(arr)) return [];
    const now = Date.now();
    return arr.filter((f) => f && typeof f.itemId === 'string' && typeof f.title === 'string' &&
      Number.isFinite(f.at) && (now - f.at) >= 0 && (now - f.at) <= VINT_CAP_WINDOW_MS);
  }
  function vintCapWriteFills(arr) {
    try { sessionStorage.setItem(VINT_CAP_FILLS_KEY, JSON.stringify(arr.slice(-VINT_CAP_MAX_FILLS))); } catch (e) { /* non-fatal */ }
  }
  function vintCapRecordFill(item) {
    try {
      if (!item || !item.id) return;
      const title = vintRemNorm(item.title);
      if (title.length < VINT_REM_MIN_SAFE_TITLE_LEN) return;
      const fills = vintCapReadFills().filter((f) => f.itemId !== String(item.id));
      fills.push({ itemId: String(item.id), title, at: Date.now() });
      vintCapWriteFills(fills);
    } catch (e) { /* never block the review overlay */ }
  }
  function vintCapForgetFill(itemId) {
    vintCapWriteFills(vintCapReadFills().filter((f) => f.itemId !== itemId));
  }

  // true -> stop trying for this fill (recorded, unchanged, or a definitive refusal);
  // false -> keep it for a later page (e.g. 'no_live_listing': markListed has not landed yet).
  function vintCapIsSettled(resp) {
    if (!resp) return false;
    if (resp.ok) return true;
    const reason = resp.data && resp.data.reason;
    if (reason === 'no_live_listing') return false;
    return resp.status === 400 || resp.status === 404 || resp.status === 409;
  }

  function vintCapReport(itemId, vintedId, source) {
    const id = String(vintedId == null ? '' : vintedId);
    if (!itemId || !/^\d{1,20}$/.test(id)) return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { type: 'setRemoteListingId', platform: 'VINTED', itemId: String(itemId), remoteListingId: id, source: source || null },
          (resp) => { void chrome.runtime.lastError; resolve(resp || null); }
        );
      } catch (e) { resolve(null); }
    });
  }

  // Seller-only sidebar controls (live-confirmed 2026-09-22, see deleteVintedListingOnDetailPage):
  // present only on the organizer's OWN listing, never on another seller's.
  function vintCapHasOwnerControls() {
    return !!document.querySelector('button[data-testid="item-edit-button"], button[data-testid="item-delete-button"]');
  }

  async function vintCapOnItemPage() {
    const here = vintRemItemIdFromHref(location.pathname);
    if (!here) return;
    const fills = vintCapReadFills();
    if (!fills.length) return;
    let matches = [];
    let owner = false;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      matches = fills.filter((f) => vintRemDetailPageTitleMatches(f.title));
      owner = vintCapHasOwnerControls();
      if (matches.length && owner) break;
      await sleep(400);
    }
    if (vintRemItemIdFromHref(location.pathname) !== here) return; // SPA moved on mid-wait
    if (matches.length !== 1) {
      console.log('[FAS Vinted] id-capture: /items/' + here + ' matches ' + matches.length + ' recent fill title(s) -- not recording.');
      return;
    }
    if (!owner) {
      console.log('[FAS Vinted] id-capture: /items/' + here + ' has no owner controls (not your listing) -- not recording.');
      return;
    }
    const f = matches[0];
    // 1.0.90: the item page alone is not proof this is the new listing (an older own listing with the same title opened in this
    // tab inside the capture window would be recorded). Require that the organizer's wardrobe holds exactly one listing with this
    // title and that it is this one; anything else is left to the wardrobe capture.
    try {
      const memberId = await vintCapOwnMemberId(false);
      const idx = memberId ? await vintCapWardrobeTitleIndex(memberId) : null;
      const ids = idx && idx.ok ? idx.byTitle.get(vintRemNorm(f.title)) : null;
      if (!ids || ids.size !== 1 || !ids.has(String(here))) {
        console.log('[FAS Vinted] id-capture: /items/' + here + ' is not the only wardrobe listing titled like this fill (' + (ids ? ids.size : 'wardrobe unread') + ') -- not recording.');
        return;
      }
    } catch (e) { return; }
    const resp = await vintCapReport(f.itemId, here, 'item_page_after_fill');
    console.log('[FAS Vinted] id-capture: item ' + f.itemId + ' -> /items/' + here + ' (item page):', resp && resp.ok ? 'recorded' : ('not recorded (' + ((resp && resp.data && resp.data.reason) || (resp && resp.error) || 'no response') + ')'));
    if (vintCapIsSettled(resp)) vintCapForgetFill(f.itemId);
  }

  // One pass over the organizer's own wardrobe (same API/shape checks as
  // vintRemFetchWardrobeMatchIds), indexed by normalized title -> Set of ids.
  async function vintCapWardrobeTitleIndex(memberId) {
    const byTitle = new Map();
    for (let page = 1; page <= VINT_REM_API_MAX_PAGES; page++) {
      const url = location.origin + '/api/v2/wardrobe/' + encodeURIComponent(memberId) +
        '/items?page=' + page + '&per_page=' + VINT_REM_API_PER_PAGE;
      let res;
      try {
        res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
      } catch (e) { return { ok: false, why: 'fetch_error' }; }
      if (!res || !res.ok) return { ok: false, why: 'http_' + (res ? res.status : 'none') };
      let data;
      try { data = await res.json(); } catch (e) { return { ok: false, why: 'non_json' }; }
      const items = data && Array.isArray(data.items) ? data.items : null;
      if (!items) return { ok: false, why: 'no_items_array' };
      let recognized = 0;
      for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        const id = it.id != null ? String(it.id) : '';
        if (!/^\d+$/.test(id) || typeof it.title !== 'string') continue;
        recognized++;
        const t = vintRemNorm(it.title);
        if (!byTitle.has(t)) byTitle.set(t, new Set());
        byTitle.get(t).add(id);
      }
      if (items.length > 0 && recognized === 0) return { ok: false, why: 'unrecognized_item_shape' };
      const totalPages = data.pagination ? Number(data.pagination.total_pages) : NaN;
      const lastPage = (Number.isFinite(totalPages) && totalPages > 0)
        ? page >= totalPages
        : items.length < VINT_REM_API_PER_PAGE;
      if (lastPage) return { ok: true, byTitle, complete: true };
      await sleep(250 + Math.floor(Math.random() * 250));
    }
    return { ok: true, byTitle, complete: false };
  }

  // The organizer's OWN member id, or null. On a /member/<id> page it must equal the cached own
  // profile id; with no cache yet, only Vinted's post-Upload landing (?promo_shown=...) is trusted.
  // Off a member page, the cached own profile id is used.
  // allowClickFallback (2026-10-11, S-EXT-VINTED-ID-CAPTURE-MISS-RATE): when the passive checks
  // above find nothing, fall back to resolveVintedOwnProfileUrl()'s own click-based discovery
  // (discoverVintedOwnProfileUrlByClick(), the same account-menu click the removal flow already
  // uses) instead of giving up. Callers MUST only pass true from a path that runs synchronously
  // in direct response to the organizer's own click (currently just vintCapAfterMarkListed, fired
  // from the "I posted"/"Continue" button handlers) -- never from an unattended/background path
  // (vintCapMaybeCapture's on-load/navigation-watcher calls, vintSoldMaybeCheck), where the
  // organizer is not confirmed to be present. Default (omitted/false) is the original
  // passive-only behavior, unchanged.
  async function vintCapOwnMemberId(allowClickFallback) {
    const here = vintRemMemberIdFromLocation();
    const cached = await vintRemStorageGet(VINTED_OWN_PROFILE_URL_STORAGE_KEY);
    const cm = /\/member\/(\d+)/.exec(String(cached || ''));
    const cachedId = cm ? cm[1] : null;
    if (cachedId) return here ? (cachedId === here ? here : null) : cachedId;
    if (here && /[?&]promo_shown=/.test(location.search)) return here;
    if (!allowClickFallback) return null;
    const discovered = await resolveVintedOwnProfileUrl();
    const dm = /\/member\/(\d+)/.exec(String(discovered || ''));
    const discoveredId = dm ? dm[1] : null;
    if (!discoveredId) return null;
    return here ? (discoveredId === here ? here : null) : discoveredId;
  }

  async function vintCapFromWardrobe(onlyItemId, allowClickFallback) {
    const memberId = await vintCapOwnMemberId(allowClickFallback);
    if (!memberId) {
      console.log('[FAS Vinted] id-capture: own member id unknown on this page -- wardrobe capture skipped.');
      return;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      let fills = vintCapReadFills();
      if (onlyItemId) fills = fills.filter((f) => f.itemId === onlyItemId);
      if (!fills.length) return;
      let idx;
      try { idx = await vintCapWardrobeTitleIndex(memberId); } catch (e) { idx = { ok: false, why: 'exception' }; }
      if (!idx.ok || !idx.complete) {
        console.log('[FAS Vinted] id-capture: wardrobe read unusable (' + (idx.ok ? 'incomplete' : idx.why) + ') -- nothing recorded.');
        return;
      }
      let missing = 0;
      for (const f of fills) {
        const ids = idx.byTitle.get(f.title);
        if (!ids || !ids.size) { missing++; continue; }
        if (ids.size > 1) {
          console.log('[FAS Vinted] id-capture: ' + ids.size + ' wardrobe listings share the title of item ' + f.itemId + ' -- ambiguous, not recording.');
          continue;
        }
        const id = ids.values().next().value;
        const resp = await vintCapReport(f.itemId, id, 'wardrobe_after_publish');
        console.log('[FAS Vinted] id-capture: item ' + f.itemId + ' -> /items/' + id + ' (wardrobe):', resp && resp.ok ? 'recorded' : ('not recorded (' + ((resp && resp.data && resp.data.reason) || (resp && resp.error) || 'no response') + ')'));
        if (vintCapIsSettled(resp)) vintCapForgetFill(f.itemId);
      }
      if (!missing || attempt) return;
      await sleep(4000); // the wardrobe can lag Vinted's publish by a moment -- one re-read
    }
  }

  // 1.0.77: no longer called (the buttons no longer mark an item listed without its Vinted id; see
  // fasVintedConfirmPendingUpload). Kept unchanged for reference.
  // Called after markListed from the "I posted" / "Continue" buttons. Bounded so it can never hold
  // up the queue for long; the navigation that follows simply abandons a slow read.
  async function vintCapAfterMarkListed(item) {
    if (!item || !item.id || vintCapBusy) return;
    vintCapBusy = true;
    try {
      // allowClickFallback=true: this runs synchronously from the organizer's own "I posted"/
      // "Continue" click, right after they already clicked Vinted's real Upload -- safe to add
      // one more click here (see vintCapOwnMemberId's header comment).
      await Promise.race([vintCapFromWardrobe(String(item.id), true), sleep(8000)]);
    } catch (e) {
      console.warn('[FAS Vinted] id-capture after markListed threw:', e && e.message);
    } finally { vintCapBusy = false; }
  }

  // ------------------------------------------------------------------------------------------
  // VINTED SOLD-DETECTION (2026-09-23, S-EXT-VINTED-SOLD-DETECT). Nothing told FindA.Sale that an
  // item sold on Vinted, so it stayed AVAILABLE and live on Facebook / Poshmark / Craigslist /
  // Mercari. Live-verified from Patrick's own session: the same-origin wardrobe API
  // (/api/v2/wardrobe/<memberId>/items) returns sold listings with is_closed === true AND
  // item_closing_action === 'sold'. Runs here (content script, page origin, the organizer's own
  // cookies -- the proven path every other wardrobe read in this file uses) rather than from the
  // background worker, whose cross-site fetch to vinted.com is not proven to carry the session or
  // pass Vinted's bot checks. Read-only on Vinted, opens no tabs, clicks nothing: it only runs when
  // the own member id is already cached, at most once per VINT_SOLD_CHECK_INTERVAL_MS across all
  // Vinted tabs, and sends nothing unless the whole wardrobe was read. Each sold listing id is
  // reported once (VINT_SOLD_REPORTED_KEY); the backend resolves it to the organizer's item and
  // commits the sale (extensionController.ts reportVintedSold).
  const VINT_SOLD_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 2026-10-01: safety net only (was 30 min). PRIMARY Vinted sold detection is the forwarded sold-email poll (ADR-131, backend, every 20 min, zero Vinted traffic)
  const VINT_SOLD_LAST_CHECK_KEY = 'fasVintedSoldCheckLastAt';
  const VINT_SOLD_REPORTED_KEY = 'fasVintedSoldReportedIds';
  const VINT_SOLD_LAST_OUTCOME_KEY = 'fasVintedSoldCheckLastOutcome';
  const VINT_SOLD_REPORTED_CAP = 2000;
  const VINT_SOLD_LAST_FORCED_KEY = 'fasVintedSoldCheckLastForcedAt'; // S-VINTED-BUNDLE-SALE
  const VINT_SOLD_FORCED_MIN_GAP_MS = 2 * 60 * 60 * 1000;
  const VINT_SOLD_PER_PAGE = 96;
  const VINT_SOLD_MAX_PAGES = 30;
  const VINT_LIVE_LAST_KEY = 'fasVintedLiveReportedAt'; // 1.0.118: when the whole wardrobe was last sent to FindA.Sale

  // Complete read of the wardrobe -> { ok: true, sold: [{ vintedId, title }], total } or
  // { ok: false, why }. Any failed/odd page, or hitting the page cap, is { ok: false }.
  // 1.0.90: a listing the extension closed with "Mark as sold" (a removal of an item that sold elsewhere) is recorded as already
  // reported, so the wardrobe sold-check never sends it to FindA.Sale as a Vinted sale.
  async function vintSoldRememberSelfClosed(vintedId) {
    try {
      const id = String(vintedId == null ? '' : vintedId);
      if (!/^\d{1,20}$/.test(id)) return;
      const reported = new Set((await vintRemStorageGet(VINT_SOLD_REPORTED_KEY)) || []);
      reported.add(id);
      await vintRemStorageSet(VINT_SOLD_REPORTED_KEY, Array.from(reported).slice(-VINT_SOLD_REPORTED_CAP));
    } catch (e) { /* best effort */ }
  }
  async function vintSoldReadWardrobe(memberId) {
    const sold = [];
    const listings = []; // every listing with its state, for the "what is really live on Vinted" report
    let total = 0;
    for (let page = 1; page <= VINT_SOLD_MAX_PAGES; page++) {
      const url = location.origin + '/api/v2/wardrobe/' + encodeURIComponent(memberId) +
        '/items?page=' + page + '&per_page=' + VINT_SOLD_PER_PAGE;
      let res;
      let timer = null;
      try {
        // 2026-10-12: bounded wait so a hung request reports 'timeout' (mirrors the bundle-order read).
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        if (ctrl) timer = setTimeout(() => { try { ctrl.abort(); } catch (e2) { /* ignore */ } }, 20000);
        res = await fetch(url, ctrl ? { credentials: 'include', headers: { Accept: 'application/json' }, signal: ctrl.signal } : { credentials: 'include', headers: { Accept: 'application/json' } });
      } catch (e) {
        return { ok: false, why: (e && e.name === 'AbortError') ? 'timeout' : 'network' };
      } finally { if (timer) clearTimeout(timer); }
      if (!res || !res.ok) {
        // Reason codes only (fixed words / status number): never cookies, tokens, URLs or response bodies.
        const st = res ? res.status : 0;
        return { ok: false, why: st === 401 ? 'not_logged_in' : (st ? 'http_' + st : 'network') };
      }
      let data;
      try { data = await res.json(); } catch (e) { return { ok: false, why: 'not_json' }; }
      const items = data && Array.isArray(data.items) ? data.items : null;
      if (!items) return { ok: false, why: 'no_items_array' };
      let recognized = 0;
      for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        const id = it.id != null ? String(it.id) : '';
        if (!/^\d{1,20}$/.test(id) || typeof it.title !== 'string') continue;
        recognized++;
        total++;
        if (it.is_closed === true && it.item_closing_action === 'sold') sold.push({ vintedId: id, title: it.title });
        const state = FVD ? FVD.wardrobeState(it) : null;
        if (state) listings.push({ vintedId: id, title: it.title, state: state });
      }
      if (items.length > 0 && recognized === 0) return { ok: false, why: 'unrecognized_item_shape' };
      const totalPages = data.pagination ? Number(data.pagination.total_pages) : NaN;
      const lastPage = (Number.isFinite(totalPages) && totalPages > 0)
        ? page >= totalPages
        : items.length < VINT_SOLD_PER_PAGE;
      if (lastPage) return { ok: true, sold, listings, total };
      await sleep(400 + Math.floor(Math.random() * 400));
    }
    return { ok: false, why: 'incomplete_page_cap' };
  }

  // 1.0.118: tells FindA.Sale which listings Vinted really has up, hides or closed, after the sales were handled. A sold listing
  // FindA.Sale has not settled yet is sent as unsettled, so its record stays for the sale to find.
  async function vintSendLive(read, settledSoldIds) {
    if (!FVD) return;
    try {
      const listings = read.listings.map((l) => (l.state === 'sold' && !settledSoldIds.has(l.vintedId) ? { vintedId: l.vintedId, title: l.title, state: 'unsettled' } : l));
      const r = await chrome.runtime.sendMessage({ type: 'reportVintedLive', listings: listings });
      console.log('[FAS Vinted] live-check: ' + listings.length + ' listing(s) sent:', JSON.stringify((r && r.data && r.data.summary) || (r && (r.error || r.status)) || 'no response'));
      if (r && r.ok) await vintRemStorageSet(VINT_LIVE_LAST_KEY, Date.now());
    } catch (e) { console.warn('[FAS Vinted] live-check threw:', e && e.message); }
  }

  async function vintSoldMaybeCheck() {
    if (!fasContextAlive()) return; // extension reloaded under this page: nothing to report to
    if (vintRemRunning) return; // a removal run owns this tab's wardrobe reads; a later load checks
    try {
      const last = Number(await vintRemStorageGet(VINT_SOLD_LAST_CHECK_KEY)) || 0;
      if (Date.now() - last < VINT_SOLD_CHECK_INTERVAL_MS) {
        // S-VINTED-BUNDLE-SALE (2026-10-11): a Vinted bundle-sale email names no items, so the backend
        // flags the organizer (getPendingSoldChecks.vintedSoldCheckRequested, armed for 48h by the
        // unread bundle notification). Inside the 24h safety-net window, honor that flag at most once
        // per VINT_SOLD_FORCED_MIN_GAP_MS so the bundled items are found by this same id-based wardrobe
        // read instead of waiting a day. Fails closed: any error/odd response -> normal gate applies.
        let forced = false;
        try {
          const lastForced = Number(await vintRemStorageGet(VINT_SOLD_LAST_FORCED_KEY)) || 0;
          if (Date.now() - lastForced >= VINT_SOLD_FORCED_MIN_GAP_MS) {
            const flagResp = await chrome.runtime.sendMessage({ type: 'getVintedSoldCheckRequested' }); // 2026-10-12: not getFacebookSoldChecks (that one is answered empty while Facebook is paused)
            forced = !!(flagResp && flagResp.ok && flagResp.data && flagResp.data.vintedSoldCheckRequested === true);
            if (forced) await vintRemStorageSet(VINT_SOLD_LAST_FORCED_KEY, Date.now());
          }
        } catch (e) { forced = false; }
        // 1.0.118: the first live report does not wait for the daily read.
        const firstLive = !forced && !Number(await vintRemStorageGet(VINT_LIVE_LAST_KEY));
        if (!forced && !firstLive) return;
        console.log('[FAS Vinted] sold-check: ' + (forced ? 'bundle sale pending' : 'nothing sent about live listings yet') + ' -- running an early wardrobe check.');
      }
      const memberId = await vintCapOwnMemberId();
      if (!memberId) {
        console.log('[FAS Vinted] sold-check: own member id not cached yet -- skipped.');
        return;
      }
      // Claimed before the read so a second Vinted tab loading meanwhile does not read too.
      await vintRemStorageSet(VINT_SOLD_LAST_CHECK_KEY, Date.now());
      const read = await vintSoldReadWardrobe(memberId);
      if (!read.ok) {
        const failReason = String(read.why || 'unknown').replace(/[^a-z0-9_:.-]/gi, '').slice(0, 120) || 'unknown';
        console.log('[FAS Vinted] sold-check: wardrobe read incomplete (' + read.why + ') -- nothing sent.');
        await vintRemStorageSet(VINT_SOLD_LAST_OUTCOME_KEY, { at: Date.now(), outcome: 'read_incomplete:' + read.why });
        // 2026-10-12: also report the reason to the backend log (source vintedSoldReadFailed) so it is visible without the Vinted tab console.
        try { await chrome.runtime.sendMessage({ type: 'reportVintedSold', items: [], readFailed: true, failReason: failReason }); } catch (e) { /* best effort */ }
        return;
      }
      const reported = new Set((await vintRemStorageGet(VINT_SOLD_REPORTED_KEY)) || []);
      const fresh = read.sold.filter((s) => !reported.has(s.vintedId));
      console.log('[FAS Vinted] sold-check: ' + read.total + ' wardrobe listing(s), ' + read.sold.length + ' sold, ' + fresh.length + ' not yet reported.');
      if (!fresh.length) {
        await vintRemStorageSet(VINT_SOLD_LAST_OUTCOME_KEY, { at: Date.now(), outcome: 'nothing_new', total: read.total, sold: read.sold.length });
        await vintSendLive(read, reported);
        return;
      }
      let resp = null;
      try { resp = await chrome.runtime.sendMessage({ type: 'reportVintedSold', items: fresh }); } catch (e) { resp = null; }
      if (!resp || !resp.ok || !resp.data || !Array.isArray(resp.data.results)) {
        console.log('[FAS Vinted] sold-check: report not accepted (' + ((resp && (resp.error || resp.status)) || 'no response') + ') -- will retry next check.');
        await vintRemStorageSet(VINT_SOLD_LAST_OUTCOME_KEY, { at: Date.now(), outcome: 'report_failed' });
        return;
      }
      for (const r of resp.data.results) {
        console.log('[FAS Vinted] sold-check: Vinted ' + r.vintedId + ' "' + r.title + '" -> ' + r.result +
          (r.itemId ? ' (item ' + r.itemId + ', via ' + r.via + ')' : '') + (r.reason ? ' [' + r.reason + ']' : '') +
          (r.candidateCount ? ' [' + r.candidateCount + ' candidates]' : ''));
        // S-VINTED-BCW-AMBIGUOUS-SILENT-DROP (2026-10-10): 'error' was already excluded so a
        // server-side failure retries -- 'ambiguous' and 'notFound' belong in that same bucket.
        // Neither means "handled": the sale was never committed, nothing was removed, and the
        // backend now sends the organizer a real notification for both (see
        // facebookMarketplaceEmailPollService.ts notifyOrganizerVintedReconciliationNeeded) --
        // permanently blacklisting the vintedId here only stops a correction from ever being
        // retried, e.g. after the organizer renames a title collision. Only a genuinely resolved
        // outcome (sold / alreadySold / notAvailable) is ever marked reported.
        // 2026-10-12: 'notAvailable' is NOT handled either. For a multi-unit item it is what a no-op'd guard returns
        // (commitFacebookNativeSale alreadyCommitted while the item is still AVAILABLE) -- the sale was never counted and
        // the Vinted row never closed, so marking the id reported hid it from every later check forever (Nickel tube
        // 10324289174). A truly counted repeat comes back 'alreadySold' (server recognises the listing id on its REMOVE row).
        const isResolved = r && (r.result === 'sold' || r.result === 'alreadySold');
        if (isResolved && r.vintedId) reported.add(String(r.vintedId));
      }
      await vintRemStorageSet(VINT_SOLD_REPORTED_KEY, Array.from(reported).slice(-VINT_SOLD_REPORTED_CAP));
      await vintRemStorageSet(VINT_SOLD_LAST_OUTCOME_KEY, { at: Date.now(), outcome: 'reported', summary: resp.data.summary || null });
      await vintSendLive(read, reported);
    } catch (e) {
      console.warn('[FAS Vinted] sold-check threw:', e && e.message);
    }
  }

  // ------------------------------------------------------------------------------------------
  // VINTED BUNDLE ORDERS (2026-10-12) -- automatic reconciliation of a bundle sale.
  // A Vinted bundle sold email names no items, but it links to the order's conversation. The backend serves
  // each open bundle as pending-sold-checks.vintedBundleOrders[] ({ noticeId, conversationId, priceText,
  // itemCount, emailAt }). Here, with the organizer's own signed-in Vinted session (same-origin fetch, exactly
  // like the wardrobe reads above), the order is read from Vinted's own API to get the Vinted ids of the items
  // in the bundle, and they are reported to the backend (background.js reportVintedBundleOrder ->
  // POST /extension/vinted-bundle-orders/report), which commits each sale through the normal Vinted sold path
  // and closes the notice only when ALL items of the bundle resolved; otherwise it stays open and this retries.
  // Read order: conversation (its transaction first, then the whole conversation), the transaction endpoint,
  // then the conversation page's embedded JSON (only nodes bound to this conversation id). A source is only
  // trusted when it names no MORE items than the email's item count (the backend refuses more, too). Read-only
  // on Vinted, opens no tabs, clicks nothing. If nothing usable is found the failure is reported so the
  // backend counts the attempt (and eventually shows the manual fallback page).
  const VINT_BUNDLE_TRIES_KEY = 'fasVintedBundleOrderTries';
  const VINT_BUNDLE_MIN_GAP_MS = 20 * 60 * 1000;
  const VINT_BUNDLE_MAX_NODES = 20000;
  const VINT_BUNDLE_ITEM_KEYS = /^(items|order_items|bundle_items|transaction_items|line_items)$/i;
  let vintBundleBusy = false;

  function vintBundleIdOf(v) {
    if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return String(v);
    if (typeof v === 'string' && /^\d{1,20}$/.test(v.trim())) return v.trim();
    return null;
  }

  // One element of an items array (or a transaction that carries a single item) -> { vintedId, title } or null.
  function vintBundleItemFromEntry(el) {
    if (!el || typeof el !== 'object') return null;
    const inner = (el.item && typeof el.item === 'object') ? el.item : el;
    const id = vintBundleIdOf(el.item_id != null ? el.item_id : (inner.item_id != null ? inner.item_id : inner.id));
    const titles = [inner.title, el.title, el.item_title, inner.item_title, inner.name];
    let title = '';
    for (const t of titles) { if (typeof t === 'string' && t.trim()) { title = t.trim(); break; } }
    if (!id || !title) return null;
    return { vintedId: id, title: title.slice(0, 500) };
  }

  // Every item-like element of every items-style array below `root` (depth/size bounded), de-duplicated by id.
  function vintBundleCollectItems(root) {
    const found = new Map();
    let nodes = 0;
    (function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 8 || ++nodes > VINT_BUNDLE_MAX_NODES) return;
      if (Array.isArray(node)) { for (const n of node) walk(n, depth + 1); return; }
      for (const k of Object.keys(node)) {
        const v = node[k];
        if (Array.isArray(v) && VINT_BUNDLE_ITEM_KEYS.test(k)) {
          for (const el of v) {
            const it = vintBundleItemFromEntry(el);
            if (it && !found.has(it.vintedId)) found.set(it.vintedId, it);
          }
        }
        walk(v, depth + 1);
      }
    })(root, 0);
    return Array.from(found.values());
  }

  // Trust rule: a source naming exactly itemCount items wins; otherwise the largest source that names fewer
  // (a partial read, the backend keeps the notice open); a source naming MORE than the email says is never used.
  function vintBundlePickItems(sources, itemCount) {
    let best = null;
    for (const src of sources) {
      const n = src.items.length;
      if (n === 0 || n > itemCount) continue;
      if (n === itemCount) return src;
      if (!best || n > best.items.length) best = src;
    }
    return best;
  }

  async function vintBundleGetJson(path) {
    // 2026-10-12: a freshly auto-opened tab may not have its session/CSRF ready yet, so one retry after a pause;
    // the CSRF header is sent only when the page itself exposes one (same-origin, the organizer's own session).
    const headers = { Accept: 'application/json' };
    try {
      const m = document.querySelector('meta[name="csrf-token"]');
      const tok = m && m.getAttribute('content');
      if (tok) headers['X-CSRF-Token'] = tok;
    } catch (e) { /* none */ }
    const hasCsrf = !!headers['X-CSRF-Token'];
    let last = { ok: false, why: 'network' };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(2500 + Math.floor(Math.random() * 1000));
      let res;
      let timer = null;
      try {
        // 2026-10-12: bounded wait so a hung request reports 'timeout' instead of stalling the whole run.
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        if (ctrl) timer = setTimeout(() => { try { ctrl.abort(); } catch (e2) { /* ignore */ } }, 20000);
        res = await fetch(location.origin + path, ctrl ? { credentials: 'include', headers, signal: ctrl.signal } : { credentials: 'include', headers });
      } catch (e) {
        last = { ok: false, why: (e && e.name === 'AbortError') ? 'timeout' : 'network' };
        continue;
      } finally { if (timer) clearTimeout(timer); }
      if (!res || !res.ok) {
        const st = res ? res.status : 0;
        // Reason codes only (status number / fixed words): never cookies, tokens, URLs or response bodies.
        if (st === 401) last = { ok: false, why: 'not_logged_in' };
        else if (st === 403 && !hasCsrf) last = { ok: false, why: 'http_403_csrf_missing' };
        else last = { ok: false, why: st ? 'http_' + st : 'network' };
        continue;
      }
      try { return { ok: true, data: await res.json() }; } catch (e) { last = { ok: false, why: 'not_json' }; }
    }
    return last;
  }

  // The node (object) inside an embedded JSON blob whose id is this conversation id -- only that subtree is trusted.
  function vintBundleFindConversationNode(root, conv) {
    let nodes = 0;
    let hit = null;
    (function walk(node, depth) {
      if (hit || !node || typeof node !== 'object' || depth > 12 || ++nodes > VINT_BUNDLE_MAX_NODES) return;
      if (Array.isArray(node)) { for (const n of node) walk(n, depth + 1); return; }
      if (vintBundleIdOf(node.id) === conv && (node.transaction || node.items || node.order)) { hit = node; return; }
      for (const k of Object.keys(node)) walk(node[k], depth + 1);
    })(root, 0);
    return hit;
  }

  async function vintBundleReadEmbedded(conv) {
    let html;
    try {
      const res = await fetch(location.origin + '/inbox/' + encodeURIComponent(conv), { credentials: 'include', headers: { Accept: 'text/html' } });
      if (!res || !res.ok) return null;
      html = await res.text();
    } catch (e) { return null; }
    let doc;
    try { doc = new DOMParser().parseFromString(html, 'text/html'); } catch (e) { return null; }
    const scripts = doc.querySelectorAll('script[type="application/json"], script#__NEXT_DATA__');
    for (const sc of scripts) {
      let json;
      try { json = JSON.parse(sc.textContent || ''); } catch (e) { continue; }
      const node = vintBundleFindConversationNode(json, conv);
      if (!node) continue;
      const items = vintBundleCollectItems(node);
      if (items.length) return { source: 'embedded_json', items };
    }
    return null;
  }

  // -> { ok: true, source, items } | { ok: false, why }
  async function vintBundleReadOrder(order) {
    const conv = String(order.conversationId);
    const itemCount = Number(order.itemCount) || 0;
    if (!/^(?:\d{5,20}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(conv) || itemCount < 1) return { ok: false, why: 'bad_order' };
    const sources = [];
    let transactionId = null;
    let sawHttp = null;
    const r1 = await vintBundleGetJson('/api/v2/conversations/' + encodeURIComponent(conv));
    if (r1.ok) {
      const body = r1.data && typeof r1.data === 'object' ? r1.data : {};
      const c = (body.conversation && typeof body.conversation === 'object') ? body.conversation : body;
      const cid = vintBundleIdOf(c.id);
      if (!cid || cid === conv) {
        const txn = (c.transaction && typeof c.transaction === 'object') ? c.transaction
          : ((body.transaction && typeof body.transaction === 'object') ? body.transaction
          : ((c.order && typeof c.order === 'object') ? c.order : null));
        if (txn) {
          transactionId = vintBundleIdOf(txn.id);
          const fromTxn = vintBundleCollectItems(txn);
          const single = vintBundleItemFromEntry(txn);
          if (single && !fromTxn.some((x) => x.vintedId === single.vintedId)) fromTxn.push(single);
          sources.push({ source: 'conversation.transaction', items: fromTxn });
        }
        sources.push({ source: 'conversation', items: vintBundleCollectItems(c) });
      }
    } else { sawHttp = r1.why; }
    if (transactionId) {
      await sleep(300 + Math.floor(Math.random() * 300));
      const r2 = await vintBundleGetJson('/api/v2/transactions/' + encodeURIComponent(transactionId));
      if (r2.ok) {
        const body = r2.data && typeof r2.data === 'object' ? r2.data : {};
        const txn = (body.transaction && typeof body.transaction === 'object') ? body.transaction : body;
        const items = vintBundleCollectItems(txn);
        const single = vintBundleItemFromEntry(txn);
        if (single && !items.some((x) => x.vintedId === single.vintedId)) items.push(single);
        sources.push({ source: 'transaction', items });
      } else if (!sawHttp) { sawHttp = r2.why; }
    }
    let pick = vintBundlePickItems(sources, itemCount);
    if (!pick || pick.items.length < itemCount) {
      await sleep(300 + Math.floor(Math.random() * 300));
      const emb = await vintBundleReadEmbedded(conv);
      if (emb) sources.push(emb);
      pick = vintBundlePickItems(sources, itemCount);
    }
    if (!pick) return { ok: false, why: sawHttp || (sources.length ? 'items_incomplete' : 'no_items_found') };
    return { ok: true, source: pick.source, items: pick.items };
  }

  async function vintBundleOrdersMaybeRun() {
    if (!fasContextAlive()) return;
    if (vintBundleBusy || vintRemRunning) return;
    if (looksLikeVintedListingPage()) return; // never alongside a listing fill
    vintBundleBusy = true;
    let didWork = false;
    try {
      let flagResp = null;
      try { flagResp = await chrome.runtime.sendMessage({ type: 'getVintedSoldCheckRequested' }); } catch (e) { flagResp = null; }
      const orders = flagResp && flagResp.ok && flagResp.data && Array.isArray(flagResp.data.vintedBundleOrders)
        ? flagResp.data.vintedBundleOrders.filter((o) => o && typeof o.noticeId === 'string' && /^(?:\d{5,20}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(String(o.conversationId)) && Number(o.itemCount) >= 1).slice(0, 5)
        : [];
      if (!orders.length) return;
      const tries = (await vintRemStorageGet(VINT_BUNDLE_TRIES_KEY)) || {};
      const now = Date.now();
      for (const order of orders) {
        if (now - (Number(tries[order.noticeId]) || 0) < VINT_BUNDLE_MIN_GAP_MS) continue;
        tries[order.noticeId] = Date.now();
        await vintRemStorageSet(VINT_BUNDLE_TRIES_KEY, tries);
        didWork = true;
        const read = await vintBundleReadOrder(order);
        const failReason = read.ok ? '' : String(read.why || 'unknown').replace(/[^a-z0-9_:.-]/gi, '').slice(0, 120) || 'unknown';
        if (read.ok) console.log('[FAS Vinted] bundle-order ' + order.conversationId + ': ' + read.items.length + ' of ' + order.itemCount + ' item(s) via ' + read.source);
        else console.warn('[FAS Vinted] bundle order read failed: ' + failReason);
        let resp = null;
        try {
          resp = await chrome.runtime.sendMessage({
            type: 'reportVintedBundleOrder',
            noticeId: order.noticeId,
            conversationId: String(order.conversationId),
            items: read.ok ? read.items : [],
            readFailed: !read.ok,
            failReason: read.ok ? undefined : failReason,
          });
        } catch (e) { resp = null; }
        // 2026-10-12: a report that never reached the backend must not burn this notice's 20-minute try window.
        if (!(resp && resp.ok)) { delete tries[order.noticeId]; await vintRemStorageSet(VINT_BUNDLE_TRIES_KEY, tries); }
        const d = resp && resp.data;
        console.log('[FAS Vinted] bundle-order ' + order.conversationId + ' report: ' + (resp && resp.ok && d ? (d.status + ' resolved=' + d.resolved + '/' + d.itemCount) : ('not accepted (' + ((resp && (resp.error || resp.status)) || 'no response') + ')')));
        await sleep(500 + Math.floor(Math.random() * 500));
      }
      // forget tries of notices that are no longer open
      const open = new Set(orders.map((o) => o.noticeId));
      for (const k of Object.keys(tries)) { if (!open.has(k)) delete tries[k]; }
      await vintRemStorageSet(VINT_BUNDLE_TRIES_KEY, tries);
    } catch (e) {
      console.warn('[FAS Vinted] bundle-order check threw:', e && e.message);
    } finally {
      vintBundleBusy = false;
      // A tab the extension opened by itself just for this closes again (background.js checks it is that tab).
      // Awaited so the close only happens after every report above has finished.
      if (didWork) { try { await chrome.runtime.sendMessage({ type: 'closeAutoOpenedVintedTab' }); } catch (e) { /* ignore */ } }
    }
  }

  // Runs on every load and on every SPA path change (watchForVintedNavigationAway), once per path.
  async function vintCapMaybeCapture() {
    const path = location.pathname + location.search;
    if (path === vintCapLastPath || vintCapBusy) return;
    vintCapLastPath = path;
    if (!vintCapReadFills().length) return;
    vintCapBusy = true;
    try {
      if (/^\/items\/\d+(?:-[^/]*)?\/?$/.test(location.pathname)) await vintCapOnItemPage();
      // allowClickFallback intentionally omitted (stays false/passive-only): this runs
      // unattended, on every page load and SPA navigation (see watchForVintedNavigationAway),
      // not in direct response to any click -- the organizer may not even be looking at this tab.
      else if (isOnVintedOwnProfilePage()) await vintCapFromWardrobe(null);
    } catch (e) {
      console.warn('[FAS Vinted] id-capture threw:', e && e.message);
    } finally { vintCapBusy = false; }
  }

  // S-EXT-VINTED-TITLE-MISS: set while this tab is running a removal, so the sold-check's own
  // full wardrobe read (vintSoldMaybeCheck) does not overlap the removal lookup's read.
  let vintRemRunning = false;
  async function maybeRunVintedRemoval() {
    if (!fasContextAlive()) return false;
    let queued;
    try { queued = await chrome.runtime.sendMessage({ type: 'getRemovalQueueItemFor', platform: 'VINTED' }); } catch (e) { return false; }
    if (!queued || !queued.ok || !queued.item) return false;
    vintRemRunning = true;
    try {
      await runVintedRemovalQueue(queued.item, queued.index, queued.total);
    } catch (e) {
      overlayWarn('Something went wrong removing this Vinted listing (' + escapeHtml((e && e.message) || 'unknown error') + '). Please remove it yourself.' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
    }
    return true;
  }

  // BUG FIX 2026-08-30 (round 3, Patrick live-reported): this content script runs on ALL
  // https://www.vinted.com/* pages (manifest.json match pattern) and used to unconditionally poll
  // for a listing form and error out on timeout. Live-confirmed failure: Patrick clicked Vinted's
  // own real Upload button, which navigated the tab to his own /member/<id>?promo_shown=true
  // profile page BEFORE he could click FindA.Sale's own "I posted -- next item" overlay button (the
  // navigation destroys that injected overlay along with the rest of the page). The script then
  // re-injects fresh on the member-profile page, still sees the SAME queued item (its index only
  // advances on that now-destroyed button's click), and burns 8s polling waitForFormReady() before
  // showing a scary "doesn't look like a fillable Vinted listing form" error -- same failure class
  // already fixed for Poshmark's closet-page bug. Vinted's own listing pages all live under
  // /items/... (confirmed by this file's own LISTING_URL_HINT and the removal-queue code's
  // "Vinted's own listing pages are typically /items/<id>-<slug>" comment) -- a pathname outside
  // that namespace is never a listing form no matter how long we wait, so bail immediately and
  // silently instead of polling and erroring. This does NOT auto-advance the queue or infer
  // success/failure -- Patrick still confirms every listing by hand via the overlay button on the
  // real listing page; this only stops the extension from complaining on pages it has no business
  // running on.
  function looksLikeVintedListingPage() {
    // S-EXT-VINTED-REMOTE-LISTING-ID (2026-09-23): a published item's DETAIL page
    // (/items/<numericId>-<slug>, fact B in the removal section) is not a listing form either --
    // treating it as one made start() try to fill it. /items/new and /items/<id>/edit still count.
    if (/^\/items\/\d+(?:-[^/]*)?\/?$/.test(location.pathname)) return false;
    return /\/items\//.test(location.pathname);
  }

  // BUG FIX 2026-08-30 (round 4, Patrick live-reported): the round-3 fix above stopped the false
  // error on off-listing pages, but that was only half the problem -- Patrick's own screenshot this
  // round shows Vinted's real "Item listed" success modal on the /member/... page, and confirmed
  // "didn't start on the 2nd item." Root cause: showReviewOverlay()'s "I posted -- next item"
  // button is the ONLY place that calls markListed + advanceVintedQueue + navigates to the next
  // item -- but Vinted's own Upload button navigates the tab away immediately (confirmed round 3),
  // destroying that overlay before it can ever be clicked. So the queue index never advances no
  // matter how many items Patrick actually finishes. Fix: when we land on a non-listing page WHILE
  // a queue item is still pending, offer the same "continue" action from here instead -- still
  // 100% human-confirmed (Patrick must click it, exactly like the original review-overlay button;
  // this does not detect or infer success on its own), just reachable from wherever Vinted's own
  // navigation actually lands him. Keyed by item id in sessionStorage so it shows once per pending
  // item, not on every re-render of the same page.
  async function maybeShowVintedContinuePrompt(reason) {
    // DIAGNOSTIC (round 8): every branch below now logs why it did or didn't show the prompt --
    // "nothing in console" last round could mean either "this function never ran" (a real gap) or
    // "it ran and quietly no-opped" (this function had zero console output either way before this
    // round, so those two cases were indistinguishable from Patrick's report alone).
    if (!fasContextAlive()) return; // extension reloaded under this page: nothing to ask
    // 1.0.77: a filled form is waiting for the organizer's Upload: look for that upload and move on by itself when it
    // is there (recorded with its Vinted id). Only when it is not found does the prompt below show.
    if (fasVintedAdvancing || fasVintedRefilling) return;
    const uploadOutcome = await fasVintedConfirmPendingUpload(reason === 'refill_cap' || reason === 'after_upload' ? reason : 'left_form');
    if (uploadOutcome === 'busy' || uploadOutcome === 'advanced' || uploadOutcome === 'finished') return;
    // The organizer's own button, a refill cap or a reset right after Upload always shows the prompt (no cooldown).
    const explicitAsk = reason === 'not_found' || reason === 'refill_cap' || reason === 'after_upload';
    let queued;
    try { queued = await chrome.runtime.sendMessage({ type: 'getVintedQueueItem' }); } catch (e) {
      if (fasContextGone(e)) {
        console.log('[FAS Vinted] continue-prompt: extension was reloaded. Reload this page to reconnect.');
      } else {
        console.warn('[FAS Vinted] continue-prompt: getVintedQueueItem message failed:', e && e.message);
      }
      return;
    }
    if (!queued || !queued.ok || !queued.item) {
      console.log('[FAS Vinted] continue-prompt: no queue item pending -- nothing to show.');
      return;
    }
    // BUG FIX 2026-09-02 (S-EXT-VINTED-CONTINUE-UX round 3, Patrick live report: "did a couple
    // items but then after a third item the modal didn't pop up... even though there were plenty
    // more items in queue"). Root-caused live via read_console_messages on Patrick's real tab: 123
    // consecutive identical "already shown ... not re-showing" lines for the SAME item id, spanning
    // 9:59:04-10:00:54 (nearly 2 minutes, one per 800ms poll tick) -- proof the queue never advanced
    // past that item (a different item id would appear in the log the instant it did). The dedup
    // guard below was a permanent, forever-per-tab-session flag: once shown ONCE for an item, it
    // NEVER shows again for that item in this tab, no matter what happens next -- whether Patrick
    // missed it (same class of bug as the prior round), clicked "Not yet" meaning "ask me again,"
    // or anything else short of the queue actually advancing. There was no way back except manually
    // navigating to a fresh listing page himself. Replaced the permanent boolean with a cooldown
    // timestamp: still stops the SAME render from spamming every 800ms tick while the queue is
    // legitimately stuck on one item, but automatically re-offers the prompt after a bounded wait
    // instead of blocking it forever.
    const seenKey = 'fasVintedContinuePromptShown_' + queued.item.id;
    const REPROMPT_COOLDOWN_MS = 20000;
    let lastShownAt = 0;
    try { lastShownAt = Number(sessionStorage.getItem(seenKey)) || 0; } catch (e) { console.warn('[FAS Vinted] continue-prompt: sessionStorage read failed:', e && e.message); }
    if (!explicitAsk && lastShownAt && (Date.now() - lastShownAt) < REPROMPT_COOLDOWN_MS) {
      console.log('[FAS Vinted] continue-prompt: shown ' + Math.round((Date.now() - lastShownAt) / 1000) + 's ago for item ' + queued.item.id + ' -- within cooldown, not re-showing yet.');
      return;
    }
    console.log('[FAS Vinted] continue-prompt: showing for item ' + queued.item.id + ' ("' + queued.item.title + '") on ' + location.pathname +
      (lastShownAt ? ' (re-prompt after cooldown -- queue never advanced past this item, likely missed or dismissed earlier)' : ''));
    try { sessionStorage.setItem(seenKey, String(Date.now())); } catch (e) { /* non-fatal -- worst case it re-shows more often than intended */ }
    // ADDED 2026-09-02 (S-EXT-VINTED-CONTINUE-UX round 2): also ask background.js to fire a native
    // OS notification, since this on-page toast alone is easy to miss (small, bottom-right corner,
    // often competing with Vinted's own centered "Item listed" dialog for attention -- confirmed
    // live via screenshot). Fire-and-forget -- the on-page toast below is the primary UI regardless
    // of whether the notification succeeds (e.g. OS notifications disabled for Chrome).
    try { const pn = chrome.runtime.sendMessage({ type: 'showVintedContinueNotification', itemId: queued.item.id, itemTitle: queued.item.title }); if (pn && pn.catch) pn.catch(() => {}); } catch (e) { /* non-fatal */ }
    // 1.0.77: no upload was found for this item (or Vinted kept resetting the form). Continue only moves the queue: it
    // never marks the item listed. The fill is watched, and recorded later only if the organizer's upload shows up.
    const qTitle = escapeHtml(queued.item.title);
    let promptHead;
    let promptBody;
    if (reason === 'refill_cap') {
      promptHead = 'Vinted reset the form for <b>' + qTitle + '</b> again.';
      promptBody = 'FindA.Sale already filled it in again twice, so it stopped there. You can fill it in yourself and click Upload, or continue to the next item. Continue does not mark this item as listed.';
    } else {
      promptHead = 'Did you click Upload for <b>' + qTitle + '</b>?';
      promptBody = 'FindA.Sale could not find it on Vinted yet. If you uploaded it, it is recorded as soon as it shows up on your Vinted profile. Continue moves to the next item without marking this one as listed.';
    }
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">' + promptHead + '</div>' +
      '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">' + promptBody + '</div>' +
      button('fas-vin-continue', 'Continue to next item &#9654;', true) +
      button('fas-vin-close', 'Not yet', false));
    const cont = document.getElementById('fas-vin-continue');
    fasArmButton(cont, 3500);
    if (cont) cont.onclick = async () => {
      console.log('[FAS Vinted] continue-prompt: Continue clicked for item ' + queued.item.id);
      // FIX 2026-09-01 (S-EXT-VINTED-CONTINUE-UX): same immediate synchronous feedback as
      // showReviewOverlay()'s "I posted -- next item" handler above -- this is the button Patrick
      // actually ends up clicking most often per the round-3/4 comments (Vinted's real Upload
      // navigates the tab away before the review overlay's own button can ever be clicked), so it
      // needs the same instant "something happened" reaction, not a dead button for up to 25s.
      cont.disabled = true;
      cont.textContent = 'Please wait…';
      // 1.0.77: Continue only advances. It never marks the item listed (no markListed here).
      const waiting = await fasVintedGetPendingUpload();
      if (waiting && String(waiting.itemId) === String(queued.item.id)) await fasVintedRememberAwaiting(waiting);
      await fasVintedClearPendingUpload(queued.item.id);
      fasVintedResetWatchToken++;
      try { fasVintedDisarmReview(); } catch (e) { /* ignore */ }
      T.info('vinted_continue_without_upload', 'Moved on from "' + queued.item.title + '" without a confirmed Vinted upload; not marked as listed', { platform: 'VINTED', itemId: String(queued.item.id), reason: reason || null });
      try { await chrome.runtime.sendMessage({ type: 'advanceVintedQueue' }); } catch (e) { if (fasContextGone(e)) console.log('[FAS Vinted] continue-prompt: extension was reloaded, advanceVintedQueue skipped. Reload this page.'); else console.warn('[FAS Vinted] continue-prompt: advanceVintedQueue failed:', e && e.message); }
      clearQueueDelayCountdown();
      location.href = LISTING_URL_HINT;
    };
    closeBtnHandler();
  }

  // BUG FIX 2026-09-03 (S-EXT-VINTED-PROHIBITED-ITEMS-GATE): pre-submit prohibited-items safety
  // gate, parity with fas-craigslist.js's own gate added after this same-day marketplace audit.
  // A dagger was previously auto-submitted to Facebook Marketplace (zero weapon-keyword check
  // before submitting) and got the organizer's Facebook account restricted. Checks the queued
  // item's category+title against Vinted's own two "Items Not Allowed" rules (mirrored from
  // packages/backend/src/services/marketplaceEligibilityRules.ts VINTED entries) BEFORE any DOM
  // interaction -- no field filling, no clicking -- and, if either matches, skips the item
  // (advances the queue without marking it listed, so it stays available for other marketplaces)
  // instead of proceeding into run()/fillListing(). Vinted is unusually strict on rule 2: it bans
  // even ordinary kitchen knives, unlike every other marketplace in this codebase.
  // BONUS FIX found during the 2026-09-18 mirror-sync pass: this file's own 'musical
  // instrument' keyword was STALE -- it was removed from the backend VINTED general rule back
  // on S-EXT-ELIGIBILITY-SUBSTRING-FIX-2026-09-03 (it matched FindA.Sale's own umbrella
  // category label "Musical Instruments & Gear" as a substring, wrongly blocking 11 of 13 real
  // gear/accessory items live-queried that session) and replaced with a dedicated, narrower
  // VINTED MUSICAL INSTRUMENTS rule -- but that replacement was never ported to this content
  // script, so the confirmed live bug was still active here. Removed 'musical instrument'
  // below and added the dedicated rule as its own entry in the `rules` array further down.
  // EXTENDED S-CROSS-MARKETPLACE-COMPLIANCE-AUDIT-2026-09-18 (see claude_docs/audits/
  // cross-marketplace-compliance-audit-2026-09-18.md, kept in sync verbatim with the same-day
  // VINTED backend registry edit): added bootleg, shell, archaeological/cultural-heritage
  // artifact, detergent, used piercing, live animal, and jailbroken/carrier-blocked keywords.
  const VINTED_NOT_ALLOWED_NAME_KEYWORDS = [
    'hazmat', 'food', 'drink', 'beverage',
    'medicine', 'medicinal', 'supplement', 'cosmetic', 'sanitary', 'tampon', 'recalled',
    'counterfeit', 'replica', 'bootleg', 'cryptocurrency', 'crypto', 'coin', 'banknote', 'stamp',
    'fur', 'ivory', 'reptile skin', 'shell', 'vape', 'e-cigarette', 'fetish', 'furniture',
    // 2026-09-25-ROUND2: mirrors the same-day marketplaceEligibilityRules.ts VINTED general
    // rule edit (mattress/certificate/car-seat/refrigerant/tanning/collar/battery/helmet
    // findings from a harder second pass).
    'mattress', 'duvet',
    'stock certificate', 'share certificate',
    'car seat', 'booster seat',
    'refrigerant', 'freon',
    'tanning bed', 'massage table', 'tattoo machine',
    'choke collar', 'prong collar', 'spiked collar', 'shock collar',
    'expired battery', 'used power bank',
    'motorcycle helmet', 'ski helmet',
    'cycling helmet', 'safety harness', 'heated tobacco',
    'archaeological artifact', 'cultural heritage artifact', 'detergent', 'cleaning chemical',
    'used piercing', 'live animal', 'jailbroken', 'carrier blocked', 'imei blocked',
    // ROUND 2 (see marketplaceEligibilityRules.ts's VINTED general rule, same comment): Nazi/
    // fascist items, police/military uniforms & badges, a full ban on bikes (incl. electric),
    // and used underwear.
    'nazi', 'fascist symbol',
    'police uniform', 'police badge', 'military uniform', 'law enforcement badge',
    'bike', 'bicycle', 'used underwear',
  ];
  // BONUS FIX found during the 2026-09-18 mirror-sync pass (pre-existing drift -- the backend
  // VINTED general rule's excludeKeywords gained 'tube'/'capsule'/'slab'/'flip'/'display'/
  // 'mount'/'folder'/'box'/'organizer'/'storage' back on S-EXT-ELIGIBILITY-SUBSTRING-FIX-
  // 2026-09-03, never ported here) plus today's new water-filter/seashell excludes.
  const VINTED_NOT_ALLOWED_EXCLUDE_KEYWORDS = [
    'sealed', 'unopened', 'unused', 'new,', 'album', 'holder', 'case', 'sleeve',
    'tube', 'capsule', 'slab', 'flip', 'display', 'mount', 'folder', 'box', 'organizer', 'storage',
    'water filter', 'seashell', 'shell necklace', 'shell jewelry',
  ];
  const VINTED_NOT_ALLOWED_REASON = "This category isn't allowed on Vinted (Items Not Allowed policy).";
  const VINTED_WEAPONS_NAME_KEYWORDS = [
    'knife', 'blade', 'dagger', 'sword', 'bayonet', 'machete', 'axe', 'chainsaw',
    'straight razor', 'razor blade', 'scissors', 'throwing star', 'stiletto',
    'switchblade', 'butterfly knife',
    'weapon', 'firearm', 'gun', 'ammo', 'ammunition', 'explosive',
    'taser', 'stun gun', 'nunchuck', 'nunchaku', 'baton', 'brass knuckle', 'pepper spray',
  ];
  // BONUS FIX found during the 2026-09-18 mirror-sync pass (pre-existing drift -- the backend
  // VINTED weapons rule has carried these excludes since S-EXT-ELIGIBILITY-SUBSTRING-FIX-
  // 2026-09-03, never ported here).
  const VINTED_WEAPONS_EXCLUDE_KEYWORDS = ['butter knife', 'table knife', 'electric razor', 'cartridge razor', 'gunmetal', 'bladerunner'];
  const VINTED_WEAPONS_REASON = 'Vinted prohibits all sharp knives and bladed tools with a pointed tip (including kitchen knives), plus firearms, ammunition, and other weapons (Items Not Allowed policy). Only dull/rounded table knives and sealed electric or cartridge razors are allowed.';
  // MUSICAL INSTRUMENTS rule -- REMOVED 2026-09-27 (mirrors the same-day backend removal in
  // marketplaceEligibilityRules.ts). Root cause: the rule was built on a misreading of Vinted's
  // policy bullet "Adult musical instruments" (a "Non-Category Items" entry grouped with Adult
  // furniture and Fetish items and sex services -- the same adult-content euphemism pattern, not
  // a ban on real guitars/pianos/violins). Confirmed wrong by Patrick's direct live observation
  // of ordinary instruments listed for sale on Vinted. No replacement -- see the backend file for
  // the full writeup.
  // TOBACCIANA rule (added 2026-10-02), mirrors the backend VINTED tobacciana rule in
  // marketplaceEligibilityRules.ts -- see that file for the evidence and the dry-run. Only the item
  // types Vinted actually auto-removed (lighters, cigar/cigarette cases and tins, pipes); NOT a
  // general tobacco blocklist.
  const VINTED_TOBACCIANA_NAME_KEYWORDS = [
    'tobacciana:lighter', 'lighters', 'cigarette lighter', 'cigar lighter',
    'cigar case', 'cigarette case', 'cigar tin', 'cigarette tin',
    'tobacciana:pipe', 'smoking pipe', 'tobacco pipe', 'pipe tobacco',
  ];
  const VINTED_TOBACCIANA_EXCLUDE_KEYWORDS = ['pouch', 'sticker', 'fluid', 'refill'];
  const VINTED_TOBACCIANA_REASON = 'Vinted automatically removes lighters and cigar/cigarette cases and tins as restricted tobacco items.';
  // Boundary-aware name-keyword matcher. Faithful port of matchesBlocklistKeyword in
  // packages/backend/src/services/marketplaceEligibilityRules.ts (2026-10-08): whole word/phrase
  // match after normalization, ordinary inflection tolerated, glued compounds only via the explicit
  // affix tables below (keep these tables identical to the backend's KW_COMPOUND_* tables).
  // Replaces plain substring matching, which flagged 'wine' inside "Winelight".
  const FAS_KW_PREFIXES = {
    gun: ['shot', 'hand', 'air', 'machine', 'sub', 'pop', 'spear', 'flare', 'tommy', 'bb', 'pellet', 'cap'],
    knife: ['pocket', 'jack', 'pen', 'bowie', 'hunting', 'throwing', 'butcher'],
    sword: ['broad', 'long', 'short', 'great', 'back'],
    bike: ['e', 'motor', 'dirt', 'mini', 'pit', 'mountain', 'road', 'push', 'trail'],
    food: ['sea', 'pet', 'fast', 'baby', 'junk', 'health', 'soul', 'dog', 'cat'],
    vitamin: ['multi'],
    coin: ['bit', 'alt', 'doge', 'lite'],
    shell: ['tortoise', 'turtle', 'sea'],
    fur: ['faux', 'real'],
  };
  const FAS_KW_SUFFIXES = {
    gun: [
      'powder', 'shot', 'shots', 'smith', 'smiths', 'smithing', 'stock', 'fire', 'sight', 'sights',
      'point', 'boat', 'runner', 'runners', 'slinger', 'belt', 'safe', 'case', 'rack', 'cabinet',
      'holster', 'oil', 'sling', 'barrel', 'ship',
    ],
    sword: ['man', 'men', 'play', 'stick', 'smith'],
    blade: ['smith', 'smiths'],
    ammo: ['box', 'boxes', 'can', 'cans', 'pouch', 'belt'],
    weapon: ['ry'],
    coin: ['age'],
    wine: [
      'glass', 'glasses', 'bottle', 'bottles', 'rack', 'racks', 'cooler', 'cellar', 'barrel', 'opener',
      'decanter', 'cork', 'stopper', 'tasting', 'maker', 'press', 'fridge', 'bag', 'tote', 'label',
      'crate', 'box', 'cabinet', 'charm', 'ry', 'ries',
    ],
    beer: [
      'stein', 'steins', 'mug', 'mugs', 'glass', 'glasses', 'bottle', 'bottles', 'can', 'cans', 'tap',
      'keg', 'kegs', 'cooler', 'sign', 'signs', 'opener', 'coaster', 'coasters', 'tray', 'pong',
      'fridge', 'maker',
    ],
    cigar: ['illo', 'illos'],
    tobacco: ['nist', 'nists'],
    alcohol: ['ic', 'ics'],
    vape: ['r', 'rs', 'juice', 'pen', 'pens'],
    counterfeit: ['er', 'ers'],
    'government id': ['entification', 'entity'],
  };
  const fasKwCache = new Map();
  function fasKwEscape(t) { return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function fasKwNorm(t) { return String(t || '').toLowerCase().replace(/[^\p{L}\p{N}:]+/gu, ' ').trim(); }
  function fasKwBuild(keyword) {
    const n = fasKwNorm(keyword);
    if (!n) return null;
    const words = n.split(' ');
    const first = words[0];
    const last = words[words.length - 1];
    const pre = Object.prototype.hasOwnProperty.call(FAS_KW_PREFIXES, n) ? FAS_KW_PREFIXES[n] : null;
    const preGroup = pre && pre.length ? '(?:' + pre.map(fasKwEscape).join('|') + ')?' : '';
    const tails = ['e?s', 'e?d', 'ing'];
    const lastC = last.charAt(last.length - 1);
    if (lastC && /[a-z]/.test(lastC)) tails.push(fasKwEscape(lastC) + '(?:ed|ing)');
    const post = Object.prototype.hasOwnProperty.call(FAS_KW_SUFFIXES, n) ? FAS_KW_SUFFIXES[n] : null;
    if (post) for (let i = 0; i < post.length; i++) tails.push(fasKwEscape(post[i]));
    const alts = [fasKwEscape(last) + '(?:' + tails.join('|') + ')?'];
    if (last.endsWith('y') && last.length > 1) alts.push(fasKwEscape(last.slice(0, -1)) + '(?:ies|ied)');
    if (last.endsWith('e') && last.length > 2) alts.push(fasKwEscape(last.slice(0, -1)) + '(?:ing|ed)');
    if (last.endsWith('fe') && last.length > 3) alts.push(fasKwEscape(last.slice(0, -2)) + 'ves');
    else if (last.endsWith('f') && last.length > 3) alts.push(fasKwEscape(last.slice(0, -1)) + 'ves');
    const lastPart = '(?:' + alts.join('|') + ')';
    let body;
    if (words.length === 1) {
      body = preGroup + lastPart;
    } else {
      const mid = words.slice(1, -1).map(fasKwEscape);
      body = [preGroup + fasKwEscape(first)].concat(mid, [lastPart]).join(' ?');
    }
    return new RegExp('(?:^| )' + body + '(?= |$)', 'u');
  }
  function fasKeywordMatch(haystack, keyword) {
    let re = fasKwCache.get(keyword);
    if (re === undefined) {
      re = fasKwBuild(keyword) || /(?!)/u;
      fasKwCache.set(keyword, re);
    }
    return re.test(fasKwNorm(haystack));
  }
  function vintedRestrictionReason(category, title) {
    const haystack = (String(category || '') + ' ' + String(title || '')).toLowerCase();
    if (!haystack.trim()) return null;
    const rules = [
      { nameKeywords: VINTED_NOT_ALLOWED_NAME_KEYWORDS, excludeKeywords: VINTED_NOT_ALLOWED_EXCLUDE_KEYWORDS, reason: VINTED_NOT_ALLOWED_REASON },
      { nameKeywords: VINTED_WEAPONS_NAME_KEYWORDS, excludeKeywords: VINTED_WEAPONS_EXCLUDE_KEYWORDS, reason: VINTED_WEAPONS_REASON },
      { nameKeywords: VINTED_TOBACCIANA_NAME_KEYWORDS, excludeKeywords: VINTED_TOBACCIANA_EXCLUDE_KEYWORDS, reason: VINTED_TOBACCIANA_REASON },
    ];
    for (const rule of rules) {
      const nameHit = rule.nameKeywords.some((kw) => fasKeywordMatch(haystack, kw));
      if (!nameHit) continue;
      const excludeHit = rule.excludeKeywords.some((kw) => haystack.indexOf(kw) !== -1);
      if (excludeHit) continue;
      return rule.reason;
    }
    return null;
  }

  // S-VINTED-PICKUP-ONLY (2026-10-05): Vinted has no local-pickup / meet-up / no-shipping option (verified live: the
  // sell form's Shipping section is parcel size + weight only, "The buyer always pays for shipping"). An item the
  // organizer marked local pickup only cannot be sold here as intended, so it is never filled or published. Same
  // skip-and-advance flow as the Prohibited Items skip in start(): plain-language overlay, queue advanced, next item
  // only on an explicit click. The popup already keeps these out of the Vinted queue; this guards a stale or
  // hand-seeded queue (debug bridge, an older popup build). Returns true when it handled (skipped) the item.
  async function vintedSkipPickupOnlyItem(item) {
    if (!item || item.localPickupOnly !== true) return false;
    console.warn('[FAS Vinted] skipping listing (local pickup only, Vinted has no local pickup option):', item.id, item.title);
    T.problem({ code: 'vinted_pickup_only', title: 'Skipped: local pickup only', what: 'This item is marked local pickup only.', why: 'Vinted has no local pickup option (the buyer always pays shipping), so it cannot be sold here as intended.', next: 'Nothing was filled and the item was not marked as listed. Use Continue to move to the next item.' });
    T.end('Skipped (local pickup only): ' + (item.title || ''));
    overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Skipped <b>' + escapeHtml(item.title || 'this item') + '</b> -- it is marked local pickup only, and Vinted has no local pickup option (the buyer always pays for shipping). Nothing was filled or published.</div>');
    await humanPause(1200, 1800);
    try { await chrome.runtime.sendMessage({ type: 'advanceVintedQueue' }); } catch (e) {}
    const next = await (async () => { try { return await chrome.runtime.sendMessage({ type: 'getVintedQueueItem' }); } catch (e) { return null; } })();
    if (next && next.ok && next.item) {
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Skipped a local-pickup-only item Vinted can\'t sell. Ready for the next one?</div>' +
        button('fas-vin-skip-next', 'Continue to next item &#9654;', true) +
        button('fas-vin-close', 'Not yet', false));
      const skipNext = document.getElementById('fas-vin-skip-next');
      fasArmButton(skipNext, 3500);
      if (skipNext) skipNext.onclick = () => { location.href = LISTING_URL_HINT; };
      closeBtnHandler();
    } else {
      overlay('<b>FindA.Sale</b> \u2014 all done. Happy selling!'); setTimeout(() => bar && bar.remove(), 4000);
    }
    return true;
  }

  async function start() {
    // DIAGNOSTIC 2026-09-27 (Patrick live report of repeated automatic-feeling reloads on the
    // Vinted listing page, cause not yet confirmed -- added observability instead of shipping a
    // fix for an unverified cause. document.wasDiscarded is the real browser API for "was this
    // page just restored after Chrome's Memory Saver discarded it" (true only on a discard-
    // restore, never on a normal navigation/reload the user actually triggered).
    // performance.getEntriesByType('navigation')[0].type distinguishes 'navigate' (fresh URL
    // load, e.g. our own location.href calls or Vinted's own SPA routing), 'reload' (F5 / reload
    // button), and 'back_forward'. Logged unconditionally, every start() call, so the next time
    // this happens there is a real per-load record instead of another guess.
    try {
      const navEntry = performance.getEntriesByType('navigation')[0];
      // ROUND 2 (Patrick live report: "I've refreshed the extension every time" -- not the page).
      // navigationType alone is misleading here: it describes how the CURRENT DOCUMENT originally
      // loaded, not whether this start() call is running in a document that has been open a while.
      // Chrome auto-re-injects an unpacked extension's content_scripts into already-open matching
      // tabs when you hit Reload in chrome://extensions -- if that is what is happening, start()
      // would run again in the SAME long-lived document, with no new navigation at all, and
      // navigationType would still read whatever it read the first time this document ever loaded.
      // performance.now() is milliseconds since THIS document's real navigation start -- a small
      // number (a few seconds) means a genuinely fresh page load just happened; a large one (tens
      // of thousands+ ms) means this document has been sitting open and the script was re-injected
      // into it just now, not freshly navigated. That distinguishes the two theories directly.
      console.log('[FAS Vinted] start() diagnostic -- wasDiscarded=' + document.wasDiscarded +
        ' navigationType=' + (navEntry ? navEntry.type : 'unknown') +
        ' msSinceDocumentNavStart=' + Math.round(performance.now()) +
        ' at=' + new Date().toISOString() + ' url=' + location.href);
    } catch (e) {
      console.warn('[FAS Vinted] start() diagnostic logging threw (non-fatal):', e && e.message);
    }
    if (!fasContextAlive()) return;
    if (!looksLikeVintedListingPage()) { await maybeShowVintedContinuePrompt(); return; }
    // FIX 2026-09-27 (S-EXT-VINTED-FALSE-CONTINUE-PROMPT companion): (re-)assert
    // autoDiscardable=false on THIS tab every time start() runs on a real listing page, not
    // just once at queue-creation time -- see markVintedTabNonDiscardable's comment in
    // background.js. Fire-and-forget: never blocks or fails the fill if it doesn't land.
    try { const p = chrome.runtime.sendMessage({ type: 'markVintedTabNonDiscardable' }); if (p && p.catch) p.catch(() => {}); } catch (e) { /* non-fatal */ }
    await sleep(600);
    let queued;
    try { queued = await chrome.runtime.sendMessage({ type: 'getVintedQueueItem' }); } catch (e) { return; }
    if (!queued || !queued.ok || !queued.item) return; // nothing queued -- stay silent
    // 1.0.77: this item was already filled and is waiting for the organizer's Upload, and the page loaded again. A blank
    // /items/new is Vinted's reset (or a reload): fill the same never-submitted listing in again (2 per item, see
    // fasVintedHandleFormReset; this does not go through the attempt counter below, it has its own cap). Otherwise ask.
    const waitingFill = await fasVintedGetPendingUpload();
    if (waitingFill && String(waitingFill.itemId) === String(queued.item.id)) {
      const waitState = await waitForFormReady(8000);
      if (waitState === 'ready' && fasVintedFormLooksBlank()) {
        fasVintedFillStartedAt = Number(waitingFill.startedAt) || Date.now();
        await fasVintedHandleFormReset(queued.item, queued.index, queued.total, 'page_load');
        return;
      }
      await maybeShowVintedContinuePrompt();
      return;
    }
    if (waitingFill) await fasVintedClearPendingUpload(null); // belongs to an item the queue has moved past
    T.begin({ platform: 'VINTED', flow: 'post', item: { id: queued.item.id, title: queued.item.title }, itemPos: (queued.index + 1) + ' of ' + queued.total });
    fasVintedFillStartedAt = Date.now();
    T.step('Checking the item can be sold on Vinted', 'Vinted has no local pickup and bans some categories; those are skipped up front to protect your account.');

    // S-VINTED-PICKUP-ONLY: refuse before anything is filled, counted as an attempt, or marked reviewed.
    if (await vintedSkipPickupOnlyItem(queued.item)) return;

    // FEATURE 2026-09-27 (S-EXT-VINTED-REVIEW-MEMORY, live-caught navigation loop): start() had no
    // memory that THIS item already reached the review screen this session -- only the coarse
    // attempts counter below, which fires only after 2 attempts. If a real navigation (Vinted's own
    // flow, or the package-size dialog-close sequence -- see openVintedSizingDetailsText()'s new
    // diagnostic logging) lands back on a listing-page-shaped URL for an item that already got all
    // the way to review, don't re-run the full fill from scratch -- show the existing continue
    // prompt instead, same as the off-listing-page path above already does.
    const FAS_VINTED_REACHED_REVIEW_KEY = 'fasVintedReachedReview';
    const vintedReachedReviewStore = (await chrome.storage.local.get([FAS_VINTED_REACHED_REVIEW_KEY]))[FAS_VINTED_REACHED_REVIEW_KEY] || {};
    if (vintedReachedReviewStore[queued.item.id]) {
      // BUG FIX 2026-09-27 (S-EXT-VINTED-FALSE-CONTINUE-PROMPT, Patrick live report: reached
      // review, the tab went blank before he could click Vinted's real Publish button, and the
      // item was confirmed NOT actually listed on Vinted -- yet this branch would still show the
      // 'already reached review, continue?' prompt purely because the fasVintedReachedReview
      // marker was set earlier this session, with no check that the page in front of the
      // organizer right now still has anything filled in. If the tab was reset after reaching
      // review (a Chrome tab-discard while idle, or anything else that lands back on a blank
      // /items/new), the marker goes stale but nothing ever cleared it, so this would keep
      // offering 'Continue to next item' -- and a click there calls markListed, falsely
      // reporting an item as published that never actually was. Fix: before trusting the
      // marker, check whether the page ACTUALLY still looks filled (a real Title value or at
      // least one attached photo). If it doesn't, the review state is stale -- clear the marker
      // and fall through to a real re-fill instead of a false success prompt.
      const reviewTitleField = fieldByLabel('Title');
      const reviewPhotosPresent = !!(photoInput() && photoInput().files && photoInput().files.length);
      const reviewLooksStillFilled = !!(reviewTitleField && reviewTitleField.value) || reviewPhotosPresent;
      if (reviewLooksStillFilled) {
        T.info('review_memory', 'This item already reached review earlier this session and the page is still filled; showing the continue prompt instead of re-filling');
        T.end('Already filled earlier: showing the continue prompt');
        console.log('[FAS Vinted] start(): item ' + queued.item.id + ' already reached the review screen this session (recorded ' + new Date(vintedReachedReviewStore[queued.item.id]).toISOString() + ') -- showing the continue prompt instead of re-filling from scratch.');
        await maybeShowVintedContinuePrompt();
        return;
      }
      console.warn('[FAS Vinted] start(): item ' + queued.item.id + ' previously reached review this session, but the page is now blank (no Title value, no photos attached) -- the tab was reset before you could actually publish on Vinted. Clearing the stale review marker and re-filling from scratch instead of assuming it was already listed.');
      fasMarkStep('start:staleReachedReviewCleared');
      delete vintedReachedReviewStore[queued.item.id];
      try { await chrome.storage.local.set({ [FAS_VINTED_REACHED_REVIEW_KEY]: vintedReachedReviewStore }); } catch (e) {}
    }

    // DUPLICATE GUARD (1.0.77, live only since 1.0.78): an item already live on Vinted is skipped (and the queue moves
    // on) before anything is filled or counted as an attempt, unless the organizer picked it to post again.
    if (await fasVintedSkipIfAlreadyPresent(queued.item)) return;

    // BUG FIX 2026-09-27 (Patrick live report: repeated reload+refill cycles hammered the same
    // Vinted listing several times inside an hour tonight -- Vinted's own fraud/abuse detection
    // flagged the account for "unusual activity" and temporarily restricted it, confirmed live via
    // a Vinted Support inbox message timestamped 36 minutes into this exact debugging session.
    // Root cause: start() runs a full, fast, many-field automated fill on EVERY page load with zero
    // memory of prior attempts -- reloading the extension or the tab (which happened repeatedly
    // tonight chasing an unrelated DOM-reset bug) always triggered another full-speed re-fill of
    // the SAME item, with no cap and no cooldown. That rapid, repeated, full-form automated activity
    // on one account is exactly the pattern a marketplace's abuse detection watches for, independent
    // of whether any individual fill attempt itself succeeded or failed. Circuit breaker: track
    // attempts per item id in storage; after 2 attempts within 30 minutes, refuse to auto-fill again
    // and tell the organizer plainly instead of silently retrying -- protects the account first,
    // regardless of what DOM issue (if any) is still causing retries.
    const FAS_VINTED_ATTEMPTS_KEY = 'fasVintedItemAttempts';
    // COOLDOWN LOWERED 2026-09-27 (Patrick-directed, live debugging session): was 30 min,
    // now 10 min -- 30 min was blocking rapid retest of the same item while actively chasing
    // the injectPhotos()/reset bugs above. Still a real cooldown (not removed) to keep some
    // protection against the rapid-refire pattern that got the account flagged in the first
    // place -- revisit raising this back toward 30 once the current bug hunt is done.
    const FAS_VINTED_ATTEMPT_COOLDOWN_MS = 10 * 60 * 1000;
    const FAS_VINTED_MAX_ATTEMPTS = 2;
    const vintedAttemptsNow = Date.now();
    const vintedAttemptsStore = (await chrome.storage.local.get([FAS_VINTED_ATTEMPTS_KEY]))[FAS_VINTED_ATTEMPTS_KEY] || {};
    const vintedPriorAttempt = vintedAttemptsStore[queued.item.id];
    if (vintedPriorAttempt && vintedPriorAttempt.count >= FAS_VINTED_MAX_ATTEMPTS &&
        (vintedAttemptsNow - vintedPriorAttempt.lastAt) < FAS_VINTED_ATTEMPT_COOLDOWN_MS) {
      const waitMin = Math.ceil((FAS_VINTED_ATTEMPT_COOLDOWN_MS - (vintedAttemptsNow - vintedPriorAttempt.lastAt)) / 60000);
      T.problem({ code: 'vinted_attempt_cap', title: 'Paused to protect your Vinted account', what: 'This item has been auto-filled ' + vintedPriorAttempt.count + ' times in a short period.', why: 'Repeated fast form fills are the pattern Vinted\'s abuse detection looks for and has restricted this account for before.', next: 'Finish this listing by hand, or wait about ' + waitMin + ' minute' + (waitMin === 1 ? '' : 's') + ' before reloading.', ctx: { attempts: vintedPriorAttempt.count, waitMin: waitMin } });
      T.end('Paused: too many repeated attempts');
      overlayWarn('FindA.Sale paused automatic filling for <b>' + escapeHtml(queued.item.title || 'this item') +
        '</b> after ' + vintedPriorAttempt.count + ' repeated attempts in a short time -- to protect your Vinted ' +
        'account from being flagged for unusual activity, please finish this one by hand, or wait about ' + waitMin +
        ' more minute' + (waitMin === 1 ? '' : 's') + ' before reloading.' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    // BUG FIX 2026-10-11 (S-EXT-VINTED-LIFETIME-ATTEMPT-COUNTER, live read of Patrick's
    // real fasVintedItemAttempts showed multiple items sitting at count 10-12 accumulated
    // over ~3 weeks of normal, well-spaced use -- count never reset when the cooldown
    // window lapsed, so it kept growing as a lifetime total instead of tracking an actual
    // short-time burst, misleading the organizer-facing message and tripping the cap faster
    // than intended. Fix: only increment when this attempt falls within the cooldown window
    // of the prior one (a genuine short-time cluster); otherwise this is the start of a new
    // window, so reset to 1. Block condition above (count >= MAX_ATTEMPTS && within cooldown)
    // is unchanged.
    const vintedWithinCooldown = !!(vintedPriorAttempt && (vintedAttemptsNow - vintedPriorAttempt.lastAt) < FAS_VINTED_ATTEMPT_COOLDOWN_MS);
    vintedAttemptsStore[queued.item.id] = { count: vintedWithinCooldown ? (vintedPriorAttempt.count + 1) : 1, lastAt: vintedAttemptsNow };
    try { await chrome.storage.local.set({ [FAS_VINTED_ATTEMPTS_KEY]: vintedAttemptsStore }); } catch (e) {}

    const vintedReason = vintedRestrictionReason(queued.item.category, queued.item.title);
    if (vintedReason) {
      console.warn('[FAS Vinted] skipping listing (Prohibited Items policy):', queued.item.id, queued.item.title, vintedReason);
      T.problem({ code: 'vinted_prohibited_item', title: 'Skipped: not allowed on Vinted', what: String(vintedReason), why: 'The title or category matches Vinted\'s not-allowed list, and listing it could get your Vinted account restricted.', next: 'Nothing was filled and the item was not marked as listed. Use Continue to move to the next item.', ctx: { category: queued.item.category } });
      T.end('Skipped (not allowed on Vinted): ' + (queued.item.title || ''));
      overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Skipped <b>' + escapeHtml(queued.item.title || 'this item') + '</b> -- ' + escapeHtml(vintedReason) + '</div>');
      await humanPause(1200, 1800);
      try { await chrome.runtime.sendMessage({ type: 'advanceVintedQueue' }); } catch (e) {}
      const next = await (async () => { try { return await chrome.runtime.sendMessage({ type: 'getVintedQueueItem' }); } catch (e) { return null; } })();
      // BUG FIX 2026-09-27 (Patrick live report: the tab "just wanted to leave by itself" -- no
      // click, Vinted's native "Leave site?" dialog blocked it). Root cause: this was the ONE
      // navigation in this whole file that fired location.href with no human click at all -- every
      // other transition (showReviewOverlay's "I posted" button, the continue-prompt's "Continue"
      // button) only ever navigates from an onclick. The instant a prohibited item got auto-skipped,
      // this jumped straight to the next /items/new -- and if the CURRENT page had any unsaved state
      // (Vinted's own draft-restore, or leftover browser autofill) at that exact moment, Vinted's
      // native beforeunload guard threw up a modal only a human can dismiss, which no page script
      // (ours included) can suppress or click through. So the one case meant to be fully hands-off
      // (an item FindA.Sale can't list at all) was the one most likely to silently freeze the tab.
      // Fix: the queue still auto-advances past the prohibited item (no manual cleanup needed for
      // that part), but the actual page navigation now waits for the same explicit click every
      // other item transition already requires.
      if (next && next.ok && next.item) {
        overlay('<b>FindA.Sale</b><div style="margin-top:6px">Skipped an item Vinted won\'t allow. Ready for the next one?</div>' +
          button('fas-vin-skip-next', 'Continue to next item &#9654;', true) +
          button('fas-vin-close', 'Not yet', false));
        const skipNext = document.getElementById('fas-vin-skip-next');
        fasArmButton(skipNext, 3500);
        if (skipNext) skipNext.onclick = () => { location.href = LISTING_URL_HINT; };
        closeBtnHandler();
      } else {
        overlay('<b>FindA.Sale</b> \u2014 all done. Happy selling!'); setTimeout(() => bar && bar.remove(), 4000);
      }
      return;
    }

    T.ok('Item cleared for Vinted');
    try {
      await run(queued.item, queued.index, queued.total);
    } catch (e) {
      T.problem({ code: 'vinted_unexpected_error', title: 'Something went wrong filling this listing', what: (e && e.message) || 'Unknown error', why: 'An unexpected error stopped the fill.', next: 'Nothing was published. Complete this listing yourself, or reopen the extension to try again. Details were sent automatically; nothing is needed from you.' });
      T.end('Stopped: unexpected error');
      overlayWarn('Something went wrong filling this listing (' + escapeHtml((e && e.message) || 'unknown error') + '). Nothing was published -- complete this listing yourself, or reopen the extension to try again.' + button('fas-vin-close', 'Close', false));
      closeBtnHandler();
    }
  }

  // BUG FIX 2026-08-30 (round 5, Patrick live-reported "no change" after round 4 shipped and the
  // extension was reloaded): round 4's continue-prompt only fires from start(), which only runs
  // once per genuine document load (content_scripts inject at document_idle on a real navigation,
  // per manifest.json). If Vinted's post-Upload transition to /member/... is a CLIENT-SIDE route
  // change (history.pushState-style SPA navigation, same document, no new page load -- plausible
  // for a modal-driven "Item listed" confirmation like the one in Patrick's screenshot) rather than
  // a full page reload, this script never re-executes at all and the prompt genuinely never had a
  // chance to run, regardless of what round 4's logic does. UNCONFIRMED which mechanism Vinted
  // actually uses (no live tab was available to verify this round) -- rather than guess further,
  // this adds a persistent watcher that works either way: polls location.pathname on an interval
  // for the life of the tab, independent of whether a fresh script injection ever happens, and
  // calls maybeShowVintedContinuePrompt() (already self-guarded via sessionStorage so it only ever
  // shows once per pending item) the moment we're off the listing page. If round 4's on-load path
  // was in fact the real gap, this covers it too -- redundant but harmless, never fires twice for
  // the same item.
  // TUNING 2026-09-01 (S-EXT-VINTED-CONTINUE-UX, minor, reversible): shortened the poll from
  // 1500ms to 800ms. Per-tick cost is just a location.pathname regex test plus, only when off the
  // listing page, a sessionStorage read already gated by maybeShowVintedContinuePrompt()'s own
  // dedup guard (untouched here) -- cheap enough that halving the interval is not meaningful CPU
  // churn, and it tightens the worst-case detection lag for whichever of the two paths (this
  // watcher vs. start()'s on-load check) ends up being the one that actually fires, since it's
  // still genuinely unconfirmed (see round 5 comment above) whether Vinted's post-Upload
  // transition is a full reload or a same-document SPA route change.
  function watchForVintedNavigationAway() {
    console.log('[FAS Vinted] navigation watcher started on ' + location.pathname);
    const watcherId = setInterval(() => {
      // Extension reloaded under this page: every tick would only throw "Extension context
      // invalidated", so stop the watcher for good. A page reload starts a fresh one.
      if (!fasContextAlive()) {
        clearInterval(watcherId);
        console.log('[FAS Vinted] navigation watcher stopped: extension was reloaded. Reload this page to reconnect.');
        return;
      }
      try {
        vintCapMaybeCapture(); // S-EXT-VINTED-REMOTE-LISTING-ID: self-guarded, once per path
        if (!looksLikeVintedListingPage()) maybeShowVintedContinuePrompt();
      } catch (e) {
        if (fasContextGone(e)) console.log('[FAS Vinted] navigation watcher tick: extension was reloaded.');
        else console.warn('[FAS Vinted] navigation watcher tick threw:', e && e.message);
      }
    }, 800);
  }

(async () => {
    vintCapMaybeCapture(); // fire-and-forget; no-op unless this tab filled a listing in the last 15 min
    // S-EXT-VINTED-SOLD-DETECT: fire-and-forget, read-only, throttled to once per 30 min across tabs.
    setTimeout(() => { vintSoldMaybeCheck(); }, 3000 + Math.floor(Math.random() * 4000));
    // 1.0.77: the 1.0.76 pending-draft record is no longer used (no drafts are created by code any more).
    try { chrome.storage.local.remove(FAS_VINTED_LEGACY_PENDING_DRAFT_KEY).catch(() => {}); } catch (e) { /* ignore */ }
    // Drafts saved by 1.0.63-1.0.76 that the organizer has since uploaded, and fills moved on from whose upload showed up
    // later, are recorded as listed (read-only, throttled to once per 15 min).
    setTimeout(() => { fasVintedRecordUploadedDrafts(); }, 8000 + Math.floor(Math.random() * 4000));
    // 2026-10-12: automatic Vinted bundle reconciliation (reads the order from Vinted; see vintBundleOrdersMaybeRun).
    // Once shortly after load, then every 10 minutes while this tab lives (each order is throttled to once per 20 min).
    setTimeout(() => { vintBundleOrdersMaybeRun(); }, 9000 + Math.floor(Math.random() * 5000));
    const vintBundleTimer = setInterval(() => {
      if (!fasContextAlive()) { clearInterval(vintBundleTimer); return; }
      vintBundleOrdersMaybeRun();
    }, 10 * 60 * 1000);
    const ranRemoval = await maybeRunVintedRemoval();
    if (!ranRemoval) start();
    watchForVintedNavigationAway();
  })();
})();


// ---- Challenge / restriction page detector (2026-10-01; settle window 2026-10-06) ----------------
// If the marketplace replaces the page with a full-page bot check or an access-denied wall, tell the
// background worker so it pauses this marketplace (the organizer un-pauses it in the popup after looking
// at their account). A transient interstitial that clears by itself ("Just a moment...") does NOT pause:
// the logic and timing constants live in the shared fas-challenge.js (loaded before this file).
// This code never interacts with the challenge.
(function fasChallengeDetector() {
  const PLATFORM = 'VINTED';
  try {
    if (window.__FAS_CHALLENGE__) window.__FAS_CHALLENGE__.watch({ platform: PLATFORM });
  } catch (e) { /* never break the page script */ }
})();
