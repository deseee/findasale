/* FindA.Sale — content script on poshmark.com (listing-creation flow).
 * CODE-ONLY, UNTESTED (2026-08-18 dispatch): no Poshmark seller account exists to verify this
 * session, so every selector in this file is a best-effort guess built from public research, not
 * a live-confirmed DOM anchor. Follows the SAME hard rules as fas-selectors.js's Facebook
 * comment (ADR-084) and fas-craigslist.js/fas-gumtree-au.js's human-owns-verification boundary:
 *   1. NEVER select by an obfuscated/hashed CSS class -- only visible label text, aria-label,
 *      role, or structural anchors (headings, placeholder text).
 *   2. Auto-publish (clicking the final "List this listing" button) is a PRO/TEAMS-only, opt-in
 *      toggle threaded from popup.js -> background.js (fasPoshmarkAutoPublish) -> here, the SAME
 *      mechanism fas-craigslist.js already uses -- NOT a blanket "never" rule. Corrected
 *      2026-08-22 (S-EXT-AUTOPUBLISH-POLICY, Patrick-directed): this file previously hard-coded
 *      "never auto-click the final publish action, no toggle" for every organizer regardless of
 *      the 2026-07-17 locked decision (full automation including auto-publish is non-negotiable,
 *      PRO/TEAMS-only opt-in) -- that was a real deviation, not a faithful implementation of extra
 *      caution Patrick asked for. Research this session found no evidence Poshmark bans accounts
 *      for listing-automation software specifically (ToS technically prohibits "automated
 *      participation" but enforcement is essentially nonexistent; large crosslisting tools like
 *      Vendoo/List Perfectly/Crosslist/PrimeLister operate openly at scale). When the toggle is
 *      off (organizer's own choice, or an automatic fallback if the List This Listing button
 *      can't be found), this script still fills the form and stops exactly as before -- the
 *      organizer reviews and submits it themselves.
 *   3. HARD-STOP on any CAPTCHA, identity-verification, or unrecognized interstitial screen --
 *      hand off to the human immediately (see looksLikeInterstitial()), never attempt to solve
 *      or click through one.
 *   4. Every selector lookup is null-checked; a missing field logs a console.warn and is skipped
 *      -- one wrong guess must never crash the rest of the autofill.
 * Every field mapping below is commented "UNVERIFIED -- confirm against live DOM" so a future
 * Chrome QA pass with a real seller account can find and fix every assumption fast.
 *
 * Poshmark's own help docs note that the web "Sell" flow may require a recent login through the
 * Poshmark mobile app to unlock certain listing features -- if this form doesn't behave as
 * expected (fields missing, flow blocked), the overlay tells the organizer to check that rather
 * than silently failing (see maybeShowAppLoginHint below).
 *
 * FindA.Sale's Item model (packages/database/prisma/schema.prisma) does NOT currently carry
 * brand, size, color, or material fields -- only title/price/condition/description/category/
 * photoUrls exist on the queue item (see popup.js startQueue / background.js
 * buildRenewalQueueItem). This file still defensively checks item.brand/item.size/item.color in
 * case that data is added later, but on every real queue item today those fields will be
 * undefined and are skipped with a warning -- NEVER invented. See this dispatch's handoff for the
 * schema follow-up flag.
 */
(function () {
  const POST_URL_HINT = 'https://poshmark.com/create-listing'; // UNVERIFIED -- best-effort guess, not live-confirmed
  // BUG FIX 2026-08-28 (S-EXT-POSHMARK-QUEUE-CONTINUATION-STALL, Patrick live report: "poshmark
  // stops at https://poshmark.com/closet/artifactm and never starts the 2nd item"): POST_URL_HINT
  // above was flagged UNVERIFIED from the day it was written and Patrick's real multi-item run just
  // confirmed it's wrong as a hard-navigation target -- location.href = POST_URL_HINT lands on the
  // closet page instead of the create-listing form (Poshmark is a SPA; a fresh full-page load of an
  // unrecognized/changed deep route redirects to a default page server-side, even if the SAME path
  // would work fine as a client-side route change from inside the already-loaded app). Root-caused
  // from the code, not guessed: SPA route mismatch on hard reload, not "the URL used to work and
  // stopped." Fix: never hard-navigate to a guessed URL for a mid-run continuation. Instead, find
  // Poshmark's own real "Sell" nav control (present in the persistent header on every logged-in
  // page, including the closet page we know for a fact renders) and .click() it so POSHMARK'S OWN
  // client-side router handles the transition exactly like a real user clicking it -- same
  // "never guess, read the real DOM" rule this whole file already follows everywhere else. Only
  // falls back to the old guessed URL (better than nothing) if no matching nav control is found at
  // all, and always warns the organizer either way so a wrong guess is never silent.
  function findPoshmarkSellNavLink() {
    const candidates = qa('a, button').filter((el) => el.offsetParent !== null);
    // Signal 0 (2026-10-15, Patrick: "poshmark opens a new tab for every item in the queue"): the header has TWO
    // matches for "sell" -- "SELL ON POSHMARK" (href /sell, target=_blank, which opens a fresh tab every click) and
    // a plain "Create Listing" link (href /create-listing, no target) that Poshmark's own SPA router handles in
    // the same tab. Live DOM-confirmed on the closet page. Prefer the same-tab link; the old signals only ran
    // into the _blank one first because it comes earlier in document order.
    const sameTab = candidates.find((el) => el.tagName === 'A' && /^(https?:\/\/(www\.)?poshmark\.com)?\/create-listing\/?(\?|#|$)/i.test(el.getAttribute('href') || '') && el.getAttribute('target') !== '_blank');
    if (sameTab) { console.log('[FAS Poshmark] Sell nav control found via Signal 0 (same-tab Create Listing link).'); return sameTab; }
    // Signal 1: exact-word "sell" as the ENTIRE visible text or aria-label (cheapest, most precise
    // -- matches a bare "Sell" control if Poshmark ever renders one that way).
    const byExactText = candidates.find((el) => norm(el.textContent) === 'sell' || norm(el.getAttribute('aria-label') || '') === 'sell');
    if (byExactText) { console.log('[FAS Poshmark] Sell nav control found via Signal 1 (exact text "sell").'); return byExactText; }
    // Signal 2: normalized text/aria-label CONTAINS "sell" as a whole word, capped at a short length
    // so this can't accidentally match a paragraph or unrelated block of copy that happens to mention
    // "sell" -- real nav controls are short labels. Patrick's 2026-08-29 live screenshot of the real
    // logged-in header shows the actual control text is "SELL ON POSHMARK" (with a leading $ icon),
    // not bare "Sell" -- exactly the case Signal 1 above can never match, and the reason Round 2
    // (byExactText only, with an href-regex fallback) fell through to the broken guessed-URL path
    // every time on Patrick's real re-test.
    const byContainsText = candidates.find((el) => {
      const text = norm(el.textContent);
      const aria = norm(el.getAttribute('aria-label') || '');
      return (text && text.length <= 40 && wordBoundaryHas(text, 'sell')) ||
        (aria && aria.length <= 40 && wordBoundaryHas(aria, 'sell'));
    });
    if (byContainsText) { console.log('[FAS Poshmark] Sell nav control found via Signal 2 (contains "sell", <=40 chars, e.g. "SELL ON POSHMARK").'); return byContainsText; }
    // Signal 3: an anchor whose own href already points at a listing-creation route, regardless of
    // its visible label (Poshmark may render an icon-only "Sell" control on some layouts) -- still a
    // real DOM anchor, not an invented URL.
    const byHrefPattern = candidates.find((el) => el.tagName === 'A' && /\/(create-listing|sell|listing\/create)(\/|$|\?)/i.test(el.getAttribute('href') || ''));
    if (byHrefPattern) { console.log('[FAS Poshmark] Sell nav control found via Signal 3 (href matches create-listing/sell route pattern).'); return byHrefPattern; }
    // Signal 4: broadest, least precise real-DOM signal -- any href, data-testid, data-test, or
    // aria-* attribute value containing "sell" case-insensitively (covers e.g. a
    // data-testid="sell-nav-link" hook, or an href containing "sell" that doesn't match Signal 3's
    // stricter route-shape regex). Still a real DOM attribute being read, never an invented value.
    const byLooseAttr = candidates.find((el) => {
      const href = el.getAttribute('href') || '';
      const testId = el.getAttribute('data-testid') || el.getAttribute('data-test') || '';
      const ariaAttrs = Array.from(el.attributes || []).filter((a) => a.name.indexOf('aria-') === 0).map((a) => a.value).join(' ');
      return /sell/i.test(href) || /sell/i.test(testId) || /sell/i.test(ariaAttrs);
    });
    if (byLooseAttr) { console.log('[FAS Poshmark] Sell nav control found via Signal 4 (loose href/data-testid/aria "sell" match).'); return byLooseAttr; }
    console.log('[FAS Poshmark] No Sell button on this page -- opening poshmark.com/create-listing directly (live-confirmed URL).');
    return null;
  }
  // BUG FIX 2026-08-29 (S-EXT-POSHMARK-BOUNCE-RETRY, Patrick-directed, based on live evidence from
  // this session's direct test): navigateToPoshmarkCreateListing() (all 3 prior rounds) was never
  // actually the blocker -- a direct hard-nav to https://poshmark.com/sell DID land on the real,
  // fillable create-listing form and the extension DID start auto-filling real fields (Brand/
  // Condition/Size all populated correctly, confirmed live). A few seconds INTO that fill, the tab
  // navigated back to the closet page on its own -- Poshmark's own router/session check bouncing the
  // route, not a wrong selector on this file's side. Since this is a genuine full page
  // navigation/reload (confirmed by the fact the "doesn't look like a fillable form" message
  // reappeared, which only a FRESH run of this content script -- re-injected after a real page
  // unload -- can produce; a client-side-only SPA route change would not re-run this script at all),
  // any state needed to recognize "we're mid-attempt, this is a bounce" has to survive that reload.
  // Module-scope JS variables do not survive a page unload; sessionStorage does (same-origin,
  // persists for the tab's lifetime across navigations, cleared when the tab/window closes) -- used
  // here instead of a plain variable for exactly that reason.
  //
  // Patrick's own diagnosis, direct quote: "I think it's a thing that requires a wait or a poll so
  // once it's back on the closet page it then tries to navigate to create-listing again." This
  // implements exactly that: a small retry-with-backoff, capped at POSH_NAV_MAX_RETRIES, gated on a
  // marker written right before every navigateToPoshmarkCreateListing() call and read back on the
  // next page load's run() (see run()'s formState === 'timeout' branch below).
  //
  // Deliberately NOT cleared the instant the form is first confirmed loaded (waitForFormReady
  // returns 'ready') -- live evidence above shows the bounce happens A FEW SECONDS INTO FILLING,
  // after the form was already confirmed ready, so clearing this early would silently disable the
  // exact retry this feature exists for. Instead it stays live for POSH_NAV_BOUNCE_WINDOW_MS (long
  // enough to cover navigation + waitForFormReady's own up-to-8s wait + a realistic fill duration)
  // and is explicitly cleared only at a genuine terminal state for this item -- published, shown to
  // the organizer for manual review, or retries exhausted (see clearPoshNavRetryState() call sites:
  // showReviewOverlay's no-more-items branch, doPoshmarkAutoPublish's end-of-run branch, run()'s own
  // give-up path, and start()'s nothing-queued early return). A brand-new
  // navigateToPoshmarkCreateListing() call for the NEXT item naturally resets attempt back to 0 with
  // a fresh timestamp, so retries never leak across items.
  const POSH_NAV_RETRY_KEY = 'fasPoshmarkNavRetryState';
  const POSH_NAV_MAX_RETRIES = 3;
  const POSH_NAV_RETRY_BACKOFF_MS = [1500, 3000, 5000]; // wait before retry 1, 2, 3 respectively
  const POSH_NAV_BOUNCE_WINDOW_MS = 20000; // best-effort: nav + up to 8s form-ready wait + realistic fill time

  function readPoshNavRetryState() {
    try {
      const raw = sessionStorage.getItem(POSH_NAV_RETRY_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.ts !== 'number' || typeof parsed.attempt !== 'number') return null;
      return parsed;
    } catch (e) { return null; }
  }
  function writePoshNavRetryState(state) {
    try { sessionStorage.setItem(POSH_NAV_RETRY_KEY, JSON.stringify(state)); } catch (e) {
      // sessionStorage unavailable (rare -- e.g. privacy mode) -- fails safe: the next page load's
      // readPoshNavRetryState() just finds nothing and falls straight through to the pre-existing
      // give-up message, same behavior as before this feature existed.
      console.warn('[FAS Poshmark] Could not persist nav-retry state (sessionStorage unavailable) -- bounce retry will not work this run:', e && e.message);
    }
  }
  function clearPoshNavRetryState() {
    try { sessionStorage.removeItem(POSH_NAV_RETRY_KEY); } catch (e) { /* nothing to clean up if this throws */ }
  }

  // BUG FIX 2026-08-29 (S-EXT-POSHMARK-DUPLICATE-PUBLISH-CLICK, Patrick live-photographic-proof
  // this session: the SAME item -- "Speaker Cable (GP1 16/2 High Power Speaker Wire) - $10" --
  // appeared 4 TIMES in his real Poshmark closet grid AFTER the round-13 advancePoshmarkQueue
  // compare-and-swap fix had already shipped). Traced against background.js (read-only reference,
  // not modified): the round-13 CAS on 'advancePoshmarkQueue' only protects the STORED QUEUE INDEX
  // from being advanced twice for the same item -- it does nothing to stop THIS TAB from clicking
  // Poshmark's real "List this item" button more than once for the same item content in the first
  // place. background.js's own S-EXT-AUTOPUBLISH-REPORTING-NET header comment documents the
  // confirmed root cause of an EARLIER two-real-live-Poshmark-listing-IDs incident on this exact
  // platform: "if Poshmark's real post-publish behavior is a hard navigation (full page load)
  // rather than a client-side route change, the content script's execution context is destroyed at
  // that exact moment, and the async continuation (markListed, advanceQueue) may simply never run."
  // doPoshmarkAutoPublish's own waitForPoshmarkPublishConfirmation() below is exactly that async
  // continuation -- a polling loop awaiting sleep(400) in a while-loop, which silently stops
  // executing forever (not throws, not rejects -- just never resumes) if the frame that owns it is
  // torn down mid-poll. When that happens, markListed/advancePoshmarkQueue/
  // navigateToPoshmarkCreateListing() below never fire from THIS tab's own fast path at all.
  // background.js's chrome.tabs.onUpdated reliability net is meant to catch this via a SEPARATE,
  // independent report+advance -- but that net explicitly does NOT drive Poshmark's tab to the next
  // item's create-listing page (its own comment: "the other 3 platforms' own content scripts drive
  // their own next-item navigation ... their SPA-style publish doesn't destroy the JS context" --
  // which directly contradicts the very reason that net exists for Poshmark in the first place).
  // So whatever page Poshmark's own post-publish redirect naturally lands the tab on re-injects this
  // file fresh. If that happens before the net's own backend report has landed (a real, unbounded
  // network race -- reportItemListedOnce's apiFetch call has no guaranteed-fast completion time),
  // this file's OWN existing checkItemListedStatus() duplicate-guard in start() reads
  // marketplaceListedPoshmark=false (server hasn't caught up yet) and lets a brand-new run() through
  // -- and if the pre-existing bounce-retry marker (POSH_NAV_RETRY_KEY, still live from this exact
  // navigation) is also still within its window, run()'s own formState==='timeout' branch retries
  // navigating straight back into a fresh create-listing form for the SAME still-not-advanced queue
  // item, fillListing()+doPoshmarkAutoPublish() run again, and "List this item" gets clicked a
  // second (third, fourth...) time for identical content -- exactly Patrick's 4x screenshot.
  //
  // Fix: a second, itemId-scoped sessionStorage marker -- same durable-across-navigation mechanism
  // already proven for POSH_NAV_RETRY_KEY above -- written the INSTANT before (not after) the real
  // "List this item" click, i.e. at the single riskiest moment where a context-destroying navigation
  // could immediately follow. Unlike checkItemListedStatus, reading this marker back on the next
  // page load needs no network round-trip at all, so it can catch the exact race window the backend
  // check cannot: "did THIS tab already click publish for this exact item a few seconds ago, even if
  // the server doesn't know it yet." On a match, this file refuses to click publish again and hands
  // off to the organizer instead -- same "never guess, hand to a human" posture already used
  // everywhere else in this file (CAPTCHA hard-stop, ambiguous closet-card match, etc.) -- rather
  // than silently risking a real duplicate Poshmark listing a second time.
  const POSH_PUBLISH_ATTEMPT_KEY = 'fasPoshmarkPublishAttemptState';
  // Covers: the publish click itself + a possible context-destroying navigation + content-script
  // re-injection + this file's own 600ms start()-settle delay + waitForFormReady's own up-to-8s poll
  // + real network/render slop, with margin. Deliberately longer than POSH_NAV_BOUNCE_WINDOW_MS
  // since this guard must outlive a FULL bounce-retry cycle (up to POSH_NAV_MAX_RETRIES attempts),
  // not just one bounce.
  const POSH_PUBLISH_ATTEMPT_WINDOW_MS = 45000;
  function readPoshPublishAttemptState() {
    try {
      const raw = sessionStorage.getItem(POSH_PUBLISH_ATTEMPT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.ts !== 'number' || !parsed.itemId) return null;
      return parsed;
    } catch (e) { return null; }
  }
  function writePoshPublishAttemptState(itemId) {
    try { sessionStorage.setItem(POSH_PUBLISH_ATTEMPT_KEY, JSON.stringify({ itemId: itemId, ts: Date.now() })); } catch (e) {
      // Fails safe, same as writePoshNavRetryState's identical note -- if sessionStorage is
      // unavailable this guard simply can't protect this run; behavior degrades to exactly what it
      // was before this fix existed, never worse.
      console.warn('[FAS Poshmark] Could not persist publish-attempt state (sessionStorage unavailable) -- duplicate-publish guard will not work this run:', e && e.message);
    }
  }
  function clearPoshPublishAttemptState() {
    try { sessionStorage.removeItem(POSH_PUBLISH_ATTEMPT_KEY); } catch (e) { /* nothing to clean up if this throws */ }
  }

  // Accepts an optional retryAttempt number so a bounce-retry (see run()'s formState === 'timeout'
  // branch) can carry its attempt count forward; omitted/0 means "a fresh navigation attempt for a
  // (new) item," which is exactly what every pre-existing call site already means and correctly
  // resets the retry counter for that item.
  async function navigateToPoshmarkCreateListing(retryAttempt) {
    const attempt = retryAttempt || 0;
    writePoshNavRetryState({ ts: Date.now(), attempt: attempt });
    const sellLink = findPoshmarkSellNavLink();
    if (sellLink) {
      // Never let the click open a new tab: strip target=_blank so the queue keeps running in ONE tab.
      try { if (sellLink.tagName === 'A' && sellLink.getAttribute('target') === '_blank') sellLink.removeAttribute('target'); } catch (e) { /* non-fatal */ }
      sellLink.click(); // SPA-safe: lets Poshmark's own router handle the route change
      return true;
    }
    console.log('[FAS Poshmark] Opening poshmark.com/create-listing directly.');
    location.href = POST_URL_HINT;
    return false;
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
  // Polls for an element to actually exist instead of a single synchronous lookup -- ported from
  // fas-mercari.js's own waitForSelector (2026-08-31, Patrick live report: Poshmark's own Price
  // field lookup was a single querySelector with zero retry, and a live DOM check on Patrick's
  // shared tab moments after a "selector not found" failure confirmed the field DID exist by
  // then -- a genuine SPA-hydration race, same class of bug already handled elsewhere in this file
  // via waitForMenuItems/waitForFormReady, just missing here specifically).
  async function waitForSelector(getEl, maxWaitMs) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      const el = getEl();
      if (el) return el;
      await sleep(300);
    }
    return null;
  }
  async function humanPause(minMs, maxMs) { await sleep(minMs + Math.random() * (maxMs - minMs)); }
  function norm(s) { return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase(); }
  // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed): openerByLabel/fieldByLabel/
  // nearestControlAfter all used plain text.indexOf(want) !== -1 to decide "this element is the
  // field I'm looking for" -- a raw substring test with no word boundary. Live-confirmed this
  // broke Category outright: openerByLabel('Category') matched the Subcategory dropdown instead
  // ("Select Subcategory (optional)" contains the literal substring "category" inside the compound
  // word "Subcategory"), so pickCategory('Category') was clicking through the WRONG dropdown the
  // entire time -- Category itself was NEVER actually touched, which is exactly why Poshmark's own
  // Size field then correctly refused with "Please select the category first" (a real Poshmark
  // validation message, not a bug on their end). wordBoundaryHas requires the target word to be a
  // whole word in the candidate text (bounded by non-letters or string edges), so "category" no
  // longer matches inside "subcategory" the same way Vinted's tokenized scoring already stopped
  // "size" matching inside "package-size".
  // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed): a bare el.click() on Poshmark's
  // Category/Size/Color/Condition drill-down menu items (real <li> elements, no __vue__ instance of
  // their own -- their click handler is bound higher up, likely via Vue event delegation) silently
  // did NOTHING -- confirmed live: calling jeansLi.click() left the menu showing the exact same
  // items afterward, while a real trusted mouse click (via the computer-use tool, not JS) correctly
  // drilled into the next level. Dispatching a full pointerdown/mousedown/pointerup/mouseup/click
  // sequence with real coordinates (from getBoundingClientRect) and bubbles/composed:true, matching
  // what a genuine mouse interaction produces, live-confirmed working identically to the real click
  // -- drilled from Men into Jeans into the fit sub-list correctly. Used for every leaf-option click
  // in this file from here on, replacing the bare .click() calls that were confirmed no-ops.
  // BUG FIX 2026-08-21 (round 2, live-Chrome-confirmed): the full pointer-event sequence above
  // fixed leaf items shaped like <li><div>Jeans</div></li>, but top-level department items
  // (Women/Men/Kids/...) are shaped differently -- <li><a data-et-name="men" ...>Men</a></li> --
  // and dispatching the SAME event sequence at the outer <li> did NOT drill down (confirmed live,
  // repeatable: 3 separate attempts on the outer <li> left the menu unchanged), while dispatching
  // the identical sequence at the INNER <a> worked correctly every time. Poshmark's click handler
  // for this level is bound to the anchor itself, not delegated up to the <li> the way the deeper
  // leaf levels are. Resolving to the innermost clickable descendant (a/button) when one exists,
  // falling back to the element itself otherwise, covers both shapes without needing to know which
  // one a given level uses.
  // BUG FIX 2026-08-22 (P0, Patrick-directed, live-Chrome-confirmed): Condition's real option
  // shape (<li><div data-et-name="listing_condition" ...><div class="fw--med">Good</div>
  // <div>description...</div></div></li>) has NO nested <a> or <button> at all, so this used to
  // fall through to dispatching on the outer <li> itself -- but Poshmark's actual click listener
  // for this widget is bound to the INNER `[data-et-name]` div specifically, a descendant of the
  // li, and a dispatched event's listeners only fire on the target element and its ANCESTORS during
  // bubbling, never on descendants -- so the real listener never received the click and Condition
  // silently failed to select despite the correct option being found (live-confirmed: dispatching
  // on the li did nothing; dispatching the identical event sequence on the inner
  // `[data-et-name]` div selected "Good" correctly, screenshot-confirmed). `[data-et-name]` is
  // Poshmark's own real test-automation/analytics hook (a structural anchor, not an obfuscated
  // utility class), consistent with this file's "never select by CSS class" rule. Checked AFTER
  // a/button (which already correctly resolves Category's department-level `<a data-et-name=...>`
  // items) so this only adds a new fallback tier -- no change for any element that already worked.
  function realClick(el) {
    if (!el) return;
    const target = el.querySelector('a, button') || el.querySelector('[data-et-name]') || el;
    const rect = target.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const opts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, buttons: 1 };
    target.dispatchEvent(new PointerEvent('pointerdown', opts));
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new PointerEvent('pointerup', opts));
    target.dispatchEvent(new MouseEvent('mouseup', opts));
    target.dispatchEvent(new MouseEvent('click', opts));
  }
  function wordBoundaryHas(text, want) {
    if (!text || !want) return false;
    const re = new RegExp('(^|[^a-z0-9])' + want.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&') + '($|[^a-z0-9])');
    return re.test(text);
  }
  // FEATURE 2026-08-22 (S-EXT-POSHMARK-GENDER-HINT, Patrick-directed): before pickCategory falls
  // back to Poshmark's own first department in the list (items0[0], live-confirmed "Women" --
  // see pickCategory's own comment), check the item's title/description for an explicit
  // men's/women's/etc word first. wordBoundaryHas already guards against a substring landmine
  // (e.g. "men" being a literal substring of "women") -- reused here for the same reason. Checked
  // against `norm()`-lowercased text, so no case handling needed here. Returns null (no change in
  // behavior) when the text carries no such word -- this does NOT make every item resolve
  // correctly, only items that actually mention a gender somewhere.
  function detectPoshmarkGenderHint(text) {
    const t = norm(text);
    const womenWords = ['women', 'womens', 'woman', 'female', 'girls', 'girl'];
    const menWords = ['men', 'mens', 'man', 'male', 'boys', 'boy'];
    for (const w of womenWords) { if (wordBoundaryHas(t, w)) return 'Women'; }
    for (const w of menWords) { if (wordBoundaryHas(t, w)) return 'Men'; }
    return null;
  }
  function bodyText() { return (document.body && document.body.innerText) || ''; }
  function q(sel) { return document.querySelector(sel); }
  function qa(sel) { return Array.from(document.querySelectorAll(sel)); }
  // 2026-10-13 (extension 1.0.7): capture the posted listing's URL/id for markListed so price/qty edits
  // can go straight to the live listing. Best-effort and NEVER throws or blocks a posting: any failure
  // (helper not loaded, no id on this page yet) returns nulls and the backend/after-the-fact capture
  // paths fill the reference in later. waitMs > 0 polls briefly for a post-submit redirect to land.
  async function fasListingRef(platform, waitMs) {
    const empty = { remoteListingId: null, remoteListingUrl: null };
    try {
      const C = (typeof self !== 'undefined' && self.FAS_LISTING_REF) || null;
      if (!C || typeof C.capturePageListingRef !== 'function') return empty;
      const deadline = Date.now() + Math.max(0, waitMs || 0);
      for (;;) {
        let r = null;
        try { r = C.capturePageListingRef(platform, location, document); } catch (e) { r = null; }
        if (r && (r.remoteListingId || r.remoteListingUrl)) return { remoteListingId: r.remoteListingId || null, remoteListingUrl: r.remoteListingUrl || null };
        if (Date.now() >= deadline) return empty;
        await new Promise((res) => setTimeout(res, 300));
      }
    } catch (e) { return empty; }
  }
  // 2026-10-17: Poshmark leaves the sell form for a page with no listing id in its URL, so fasListingRef() usually finds nothing and the
  // item was saved with no id (then edited by exact title, which refuses when titles repeat). Fallback: re-read the live closet. This is
  // only trusted when the last closet check before publishing found NO live copy of this title (marker below), so exactly one live
  // exact-title match afterwards is the listing just posted. Two or more matches (or a truncated read) are never guessed.
  const POSH_CLEAR_KEY = 'fasPoshClosetClearItem';
  function poshMarkClosetClear(itemId, clear) { try { if (clear) sessionStorage.setItem(POSH_CLEAR_KEY, String(itemId)); else sessionStorage.removeItem(POSH_CLEAR_KEY); } catch (e) { /* optional */ } }
  function poshWasClosetClear(itemId) { try { return sessionStorage.getItem(POSH_CLEAR_KEY) === String(itemId); } catch (e) { return false; } }
  async function fasPoshCaptureFromCloset(item, ref) {
    if (ref && ref.remoteListingId) return ref;
    if (!item || !poshWasClosetClear(item.id)) return ref;
    const C = (typeof self !== 'undefined' && self.FAS_LISTING_REF) || null;
    if (!C || typeof C.pickPostedListing !== 'function') return ref;
    for (let attempt = 0; attempt < 4; attempt++) {
      await sleep(attempt === 0 ? 2000 : 3000);   // the closet can lag the publish by a few seconds
      let r = null;
      try { r = await fasPoshClosetDupCheck(item); } catch (e) { r = null; }
      if (!r || r.state === 'failed') continue;
      const pick = C.pickPostedListing('POSHMARK', r.state === 'dup' ? r.live : [], !!r.truncated);
      if (pick.ref) { tInfo('listing_ref_closet', 'Captured the new Poshmark listing id from your closet', { id: pick.ref.remoteListingId }); return pick.ref; }
      if (pick.reason === 'ambiguous') { tWarn('listing_ref_ambiguous', 'More than one live listing has this title now, so the new listing id was not guessed', { count: pick.count }); break; }
    }
    return ref;
  }
  function escapeHtml(s) { return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // ---- FAS_TRACE wiring (extension 1.0.13): plain-language step narration + diagnostics. Every call is guarded so a missing or
  // broken fas-trace.js can never break posting. Overlay bar (overlay()) is unchanged; the FAS_TRACE panel is additive.
  function T() { try { return (typeof window !== 'undefined' && window.FAS_TRACE) || null; } catch (e) { return null; } }
  function tBegin(queued) {
    try { const t = T(); if (t) t.begin({ platform: 'POSHMARK', flow: 'post', item: { id: queued.item.id, title: queued.item.title }, itemPos: (queued.index + 1) + ' of ' + queued.total }); } catch (e) { /* never break posting */ }
  }
  function tStep(what, why, ctx) { try { const t = T(); if (t) t.step(what, why, ctx); } catch (e) { /* ignore */ } }
  function tOk(msg, ctx) { try { const t = T(); if (t) t.ok(msg, ctx); } catch (e) { /* ignore */ } }
  function tInfo(code, msg, ctx) { try { const t = T(); if (t) t.info(code, msg, ctx); } catch (e) { /* ignore */ } }
  function tWarn(code, msg, ctx) { try { const t = T(); if (t) t.warn(code, msg, ctx); } catch (e) { /* ignore */ } }
  function tError(code, msg, ctx) { try { const t = T(); if (t) t.error(code, msg, ctx); } catch (e) { /* ignore */ } }
  function tProblem(o) { try { const t = T(); if (t) t.problem(o); } catch (e) { /* ignore */ } }
  function tEnd(summary, ctx) { try { const t = T(); if (t) t.end(summary, ctx); } catch (e) { /* ignore */ } }

  // markListed / advance wrappers: same messages as before, but the backend result is now always logged (ok flag, deduped, error).
  async function fasPoshMarkListed(itemId, ref) {
    ref = ref || {};
    let res = null, err = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'markListed', itemId: itemId, remoteListingId: ref.remoteListingId || null, remoteListingUrl: ref.remoteListingUrl || null, platform: 'POSHMARK' });
    } catch (e) { err = (e && e.message) || String(e); }
    const ctx = { ok: !!(res && res.ok), deduped: !!(res && res.deduped), status: res && (res.status || res.httpStatus) || null, error: (res && res.error) || err || null, hasRemoteId: !!ref.remoteListingId, hasRemoteUrl: !!ref.remoteListingUrl };
    if (res && (res.ok || res.deduped)) tInfo('mark_listed_ok', 'Told FindA.Sale this item is listed on Poshmark' + (res.deduped ? ' (already reported)' : ''), ctx);
    else tWarn('mark_listed_failed', 'Could not tell FindA.Sale this item is listed on Poshmark (the item may be offered again later)', ctx);
    return res;
  }
  async function fasPoshAdvance(itemId, skipped) {
    let res = null, err = null;
    // 1.0.66: `skipped` (a short reason) marks a "Skip this item" advance; background.js logs it and does not count it as a post.
    const msg = { type: 'advancePoshmarkQueue', itemId: itemId };
    if (skipped) msg.skipped = skipped;
    try { res = await chrome.runtime.sendMessage(msg); } catch (e) { err = (e && e.message) || String(e); }
    if (res && res.ok) tInfo('queue_advanced', 'Moved the queue to the next item', { alreadyAdvanced: !!res.alreadyAdvanced, index: res.index, total: res.total, hasNext: !!res.item });
    else tWarn('queue_advance_failed', 'Could not advance the Poshmark queue', { error: (res && res.error) || err || 'no_response' });
    return res;
  }

  // ---- Prohibited Items pre-submit safety gate (SAFETY, added S-EXT-POSHMARK-PROHIBITED-GATE-
  // 2026-09-03 -- parity with fas-craigslist.js's craigslistRestrictionReason/CL_PROHIBITED_NAME_
  // KEYWORDS). Background: a dagger was auto-submitted to Facebook Marketplace because that
  // platform's content script had zero weapon-keyword check before submitting, which got the
  // organizer's Facebook account restricted. Every marketplace content script was audited in
  // response; this is Poshmark's version of the same fix. Mirrors
  // packages/backend/src/services/marketplaceEligibilityRules.ts's two POSHMARK CATEGORY_BLOCKLIST
  // rules and its checkEligibility()/buildHaystack() logic exactly: haystack = normalized
  // "category title" (lowercased, whitespace-collapsed -- norm() here is the same transform as that
  // file's normText()), a rule blocks on any nameKeywords substring match unless an excludeKeywords
  // substring also matches, and every rule is evaluated in order (first blocking rule wins). Kept
  // as a local copy (not imported) because this is a browser content script with no access to the
  // backend package -- if the backend registry's POSHMARK rules ever change, this list must be
  // updated to match by hand.
  const POSHMARK_PROHIBITED_RULES = [
    {
      // 2026-10-17: mirrors the backend rule. The old blanket electronics block ('electronics',
      // 'computer', 'laptop', 'television', 'appliance', 'printer', 'camera') was removed: Poshmark's
      // Prohibited Items Policy lists Electronics as RESTRICTED (factory reset + sign out of accounts),
      // not prohibited. Remaining keywords are the genuinely prohibited/restricted-to-new classes.
      nameKeywords: [
        'food', 'opened beauty', 'used beauty', 'opened cosmetic', 'used cosmetic',
        'used personal care', 'used underwear', 'used sock', 'counterfeit', 'replica', 'recalled',
      ],
      excludeKeywords: ['sealed', 'unopened', 'new,', 'nwt', 'nwot'],
      reason: 'This category isn\'t supported on Poshmark (prohibited item under Poshmark\'s Prohibited Items Policy).',
    },
    {
      // 2026-10-17: mirrors the backend narrow rule (source: Poshmark 2021 "What Not to List":
      // "Cell phones, DVDs, furniture, appliances" outside the Electronics Market).
      nameKeywords: ['cell phone', 'cellphone', 'smartphone', 'iphone', 'dvd', 'major appliance'],
      excludeKeywords: [
        'case', 'cover', 'charger', 'cable', 'cord', 'adapter', 'mount', 'holder', 'stand', 'strap',
        'screen protector', 'accessory', 'accessories', 'player', 'remote',
      ],
      reason: 'Poshmark doesn\'t allow cell phones, DVDs or major appliances (Poshmark\'s "What Not to List").',
    },
    {
      // Weapons/alcohol (backend rule, added S-CROSS-MARKETPLACE-AUDIT-2026-09-03): confirmed via
      // Poshmark's own Prohibited Items Policy (poshmark.com/prohibited_items_policy) -- firearms,
      // weapons, knives, ammunition, and alcohol are prohibited.
      nameKeywords: [
        'weapon', 'firearm', 'gun', 'ammo', 'ammunition', 'knife', 'switchblade',
        // 2026-09-25: closes a real dagger/sword/bayonet gap -- mirrors the backend
        // marketplaceEligibilityRules.ts POSHMARK rule fix, same session, same reasoning.
        'dagger', 'sword', 'bayonet',
        // 2026-09-25: weapon-synonym additions, mirrors the same-day
        // marketplaceEligibilityRules.ts POSHMARK weapons rule edit.
        'brass knuckle', 'nunchuck', 'nunchaku', 'baton', 'pepper spray', 'butterfly knife',
        'machete', 'throwing star',
        'alcohol', 'liquor', 'wine', 'beer',
      ],
      // RESOLVED S-CROSS-MARKETPLACE-COMPLIANCE-AUDIT-2026-09-18 (Patrick decision
      // 2026-09-18, mirrored verbatim from the same-day marketplaceEligibilityRules.ts edit):
      // tightened to match Poshmark's v4.1 "table knives" (dull blade) exception exactly --
      // kitchen/cutlery/multitool are no longer exempt, so ordinary chef/kitchen knives are now
      // blocked here same as any other knife, reducing account-strike risk.
      excludeKeywords: ['table knife', 'butter knife', 'gunmetal'],
      reason: 'Poshmark prohibits firearms, weapons, knives, and ammunition (only dull-bladed table knives are allowed), plus alcohol (Prohibited Items Policy, v4.1).',
    },
    // NEW RULE added 2026-09-25 -- mirrors the new POSHMARK LAW ENFORCEMENT / GOVERNMENT
    // IMPERSONATION rule in marketplaceEligibilityRules.ts (see that rule's own comment for
    // sourcing/caveats: corroborated via a secondary source, not a direct primary-source quote).
    {
      // 2026-09-25-ROUND2: mirrors the same-day marketplaceEligibilityRules.ts POSHMARK
      // impersonation-rule edit (vaccine/immunization cards, airline-crew uniforms).
      nameKeywords: ['police badge', 'police uniform', 'law enforcement badge', 'military uniform', 'government id', 'vaccine card', 'immunization card', 'airline uniform', 'flight attendant uniform', 'pilot uniform'],
      excludeKeywords: [],
      reason: 'Poshmark prohibits impersonation and official items such as law enforcement or military badges, uniforms, government IDs, or vaccine cards (Prohibited Items Policy).',
    },
    // NEW RULE added S-CROSS-MARKETPLACE-COMPLIANCE-AUDIT-2026-09-18 (see claude_docs/audits/
    // cross-marketplace-compliance-audit-2026-09-18.md), mirrors the new third POSHMARK
    // backend rule verbatim: v4.1 policy (effective 2026-08-27) separately bans drugs/tobacco/
    // paraphernalia, certain medical devices, hazardous materials, and endangered-animal
    // products -- none of the rules above covered any of this.
    {
      nameKeywords: [
        'drug', 'cannabis', 'hemp', 'cbd', 'paraphernalia', 'baby formula',
        'medical device', 'contact lens', 'breast pump', 'pill press',
        'hazardous material', 'aerosol', 'combustible', 'pesticide', 'radioactive',
        'turtle shell', 'pangolin', 'big cat fur',
        // 2026-09-25-ROUND2: mirrors the same-day marketplaceEligibilityRules.ts POSHMARK
        // drugs/hazmat/animal rule edit (ivory/tusk/shark fin were missing here, unlike every
        // other platform in this file).
        'ivory', 'tusk', 'shark fin',
      ],
      excludeKeywords: [],
      reason: 'Poshmark prohibits drugs/paraphernalia, certain medical devices, hazardous materials, and endangered-animal products (Prohibited Items Policy, v4.1).',
    },
    // 2026-09-25-ROUND2: mirrors the new POSHMARK HATE SYMBOLS / SANCTIONED-COUNTRY GOODS rule
    // in marketplaceEligibilityRules.ts.
    {
      nameKeywords: ['nazi', 'fascist symbol', 'cuban cigar', 'made in cuba', 'made in iran', 'made in north korea'],
      excludeKeywords: [],
      reason: 'Poshmark prohibits hate symbols/violent extremist items and goods originating from sanctioned countries (Prohibited Items Policy).',
    },
  ];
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
  function poshmarkRestrictionReason(category, title) {
    const haystack = norm(String(category || '') + ' ' + String(title || ''));
    if (!haystack.trim()) return null;
    for (const rule of POSHMARK_PROHIBITED_RULES) {
      const isBlocked = rule.nameKeywords.some((kw) => fasKeywordMatch(haystack, kw));
      if (!isBlocked) continue;
      const isExcluded = rule.excludeKeywords.some((kw) => haystack.indexOf(kw) !== -1);
      if (isExcluded) continue;
      return rule.reason;
    }
    return null;
  }

  // ---- CAPTCHA / interstitial hard-stop (non-negotiable product/legal requirement, same
  // boundary as fas-craigslist.js's phone/email verification handling and fas-gumtree-au.js's
  // sign-in wall) -- broad, best-effort text/DOM scan. False positives (pausing when nothing was
  // actually there) are an acceptable cost; false negatives (proceeding past a real CAPTCHA) are
  // not, so this is deliberately generous. ----
  function looksLikeInterstitial() {
    if (q('iframe[src*="captcha" i]') || q('iframe[title*="captcha" i]') || q('iframe[src*="hcaptcha" i]') || q('iframe[src*="recaptcha" i]')) return true;
    if (q('[class*="captcha" i]') === null) { /* no-op: never select by class name for ACTION, only as a detection heuristic string-match below */ }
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
    // signals -- only count them if looksLikeSellForm() is false, i.e. we're not already on the
    // real fillable form -- a present, fillable form is strong countervailing evidence against a
    // genuine lockout state.
    const weakSignals = ['security check', 'verify your identity', 'two-factor', 'one-time code'];
    if (weakSignals.some((s) => lower.indexOf(s) !== -1) && !looksLikeSellForm()) return true;
    return false;
  }

  // ---- overlay UI (same bottom-right bar pattern as fas-craigslist.js / fas-gumtree-au.js) ----
  let bar;
  function ensureBar() {
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'fas-poshmark-bar';
      bar.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:360px;' +
        'background:#1f2a24;color:#f3f5f2;border:1px solid #3c8c5a;border-radius:12px;padding:14px 16px;' +
        'font:14px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.4)';
      document.documentElement.appendChild(bar);
    }
    return bar;
  }
  // 1.0.71: Poshmark label-cost heads-up for the item being filled (see poshLabelHeadsUpText). Appended under every
  // overlay message for that item, so it stays visible while filling, publishing and on a flag hold. '' = nothing.
  let poshLabelNoteHtml = '';
  function overlay(html) { ensureBar().innerHTML = html + poshLabelNoteHtml; }
  function overlayInfo(text) { overlay('<b>FindA.Sale</b><div style="margin-top:6px;font-size:13px;color:#cfe3d6">' + text + '</div>'); }
  function overlayWarn(text) { overlay('<b>FindA.Sale</b><div style="margin-top:6px;font-size:12px;color:#ffcf7a">' + text + '</div>'); }

  // ---- queue-advance countdown (2026-08-31, parity with fas-content.js/fas-craigslist.js's
  // countdown -- Patrick live report: Poshmark showed no indication anything was happening between
  // queued items, same gap Craigslist had before its own 2026-08-31 fix). Purely cosmetic --
  // background.js's own humanQueueDelay() pacing pause runs regardless of this; it only reflects
  // that same delay via a one-way 'fasQueueDelayStarted' notification (background.js's
  // advancePoshmarkQueue handler now passes the real tab id for this -- see that file's own
  // comment for the matching root-cause fix on the sending side).
  let queueDelayInterval = null;
  function clearQueueDelayCountdown() {
    if (queueDelayInterval) { clearInterval(queueDelayInterval); queueDelayInterval = null; }
  }
  function startQueueDelayCountdown(totalMs) {
    clearQueueDelayCountdown();
    const deadline = Date.now() + Math.max(0, Number(totalMs) || 0);
    const renderTick = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      overlayInfo('Pacing pause before the next item: ' + remaining + 's (this is normal, not a stall)\u2026');
      if (remaining <= 0) clearQueueDelayCountdown();
    };
    renderTick();
    queueDelayInterval = setInterval(renderTick, 1000);
  }
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'fasQueueDelayStarted' && typeof msg.ms === 'number') {
      startQueueDelayCountdown(msg.ms);
    }
  });
  function button(id, label, primary) {
    return '<button id="' + id + '" style="margin-top:10px;margin-right:8px;padding:7px 12px;border-radius:8px;border:none;cursor:pointer;' +
      'font-weight:600;font-size:13px;background:' + (primary ? '#3c8c5a' : '#3a4842') + ';color:#fff">' + label + '</button>';
  }
  function closeBtnHandler() { const c = document.getElementById('fas-posh-close'); if (c) c.onclick = () => bar && bar.remove(); }

  // ---- generic label/aria/role-based field helpers (never CSS classes) ----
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
    // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed): the old single-pass loop
    // accepted the FIRST element whose text merely CONTAINED the label word as a substring, with no
    // preference for an actual field-label-shaped match over incidental prose -- live-confirmed
    // this made nearestControlAfter('Brand') match Poshmark's own TITLE section helper text
    // ("Share key details like Brand, Size, and Color.", a <p> that appears BEFORE the real
    // Brand field in document order) instead of the real Brand label (a bare `<div>Brand</div>`
    // appearing later), walked forward from that WRONG paragraph, and returned the TITLE input --
    // which then got overwritten with the Brand value ("Adidas") after Title had already been
    // filled correctly, confirmed live: the Title field showed "Adidas" instead of the real title
    // after a real fillListing() run. Fixed with two passes: first look for an EXACT text match
    // (real Poshmark field labels are always a single bare word, e.g. "Brand", "Size" -- never a
    // full sentence), only falling back to substring matching if no exact match exists anywhere,
    // and even then skipping any candidate whose text contains a comma (the reliable signal of
    // descriptive/instructional prose like the Title helper text, never a real field label).
    function tryCandidates(list) {
      for (const el of list) {
        if (el.querySelector(CONTROL_SELECTOR)) continue;
        let control = searchFollowingSiblings(el, 6);
        if (control) return control;
        let ancestor = el.parentElement;
        for (let up = 0; up < 3 && ancestor; up++) {
          control = searchFollowingSiblings(ancestor, 3);
          if (control) return control;
          ancestor = ancestor.parentElement;
        }
      }
      return null;
    }
    const exact = headingCandidates.filter((el) => norm(el.textContent) === want);
    const exactResult = tryCandidates(exact);
    if (exactResult) return exactResult;
    const loose = headingCandidates.filter((el) => {
      const txt = norm(el.textContent);
      return txt && txt.length <= 80 && wordBoundaryHas(txt, want) && txt.indexOf(',') === -1;
    });
    return tryCandidates(loose);
  }
  function fieldByLabel(labelText) {
    const want = norm(labelText);
    const labels = qa('label');
    for (const lab of labels) {
      const txt = norm(lab.getAttribute('aria-label') || lab.textContent);
      if (txt === want || wordBoundaryHas(txt, want)) {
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
  // A clickable "opener" (button/combobox/select-like div) for a labeled field, used for
  // category/brand/size/color pickers that aren't plain <input>/<textarea>.
  // *** RESOLVED 2026-08-20 (S-EXT-BATCH, P0, live-Chrome-confirmed -- supersedes the prior
  // "confirmed platform limitation" note from S-EXT-BATCH-10 below, kept only for history): the
  // prior note assumed chrome.debugger/CDP was the only way to produce a click Poshmark's dropdown
  // would accept, and that assumption was WRONG -- confirmed this session by checking what real,
  // working competitor extensions actually declare in their Chrome Web Store manifests (Vendoo
  // Crosslist Extension v3, 60K users, and Crosslist, 10K users, both list Poshmark support; NEITHER
  // has ever requested the "debugger" permission in their full multi-year permission-change
  // history). The real fix: Poshmark's dropdown is a Vue 2 component (data-test="dropdown", a real
  // `__vue__` instance is present on the element, componentName "Dropdown", with a local reactive
  // data property `isExpaned` controlling visibility) -- not React, and not something any DOM-event
  // trick (trusted or synthetic) needed to fake at all. Setting `opener.__vue__.isExpaned = true`
  // directly opens the real menu -- screenshot-confirmed live. Once open, plain .click() on the
  // leaf option elements works normally (also confirmed live: clicking "Men" correctly drilled into
  // that subcategory) -- only the OPENER needed this treatment. See vueOpenDropdown() below, used by
  // both fillSelectLike and pickCategory in place of the old opener.click().
  //
  // ORIGINAL NOTE (S-EXT-BATCH-10, 2026-08-20, kept for history -- the "only chrome.debugger can do
  // this" conclusion below is superseded by the finding above): Poshmark's custom dropdown fields
  // (Category/Size/Color/Condition -- all share the same `data-test="dropdown"` component) do not
  // open in response to a plain el.click(), a full pointer-event sequence at real screen
  // coordinates, el.focus()+keydown Enter, or clicking the inner dropdown-container child --
  // confirmed live, all failed with zero new DOM nodes. A real mouse click via Chrome's own input
  // pipeline opened it correctly. ***
  function openerByLabel(labelText) {
    const want = norm(labelText);
    const direct = document.querySelector('[aria-label="' + labelText + '"]');
    if (direct) return direct;
    // Added [role="switch"] (BUG FIX 2026-08-19, S-EXT-BATCH-2, P1) -- toggle-switch semantics are
    // common on modern SPA forms (e.g. Grailed's international-shipping region toggles) and were
    // entirely absent from this candidate list before, a likely contributor to those toggles never
    // being found at all.
    const candidates = qa('[role="combobox"], [role="button"], [role="switch"], button, select, div[tabindex]');
    // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed root cause of Size never filling
    // -- and Poshmark's own "Please select the category first" message staying stuck even after
    // Category genuinely committed): live-confirmed via Poshmark's own Vue instance that Category
    // DOES set the real categoryId correctly and Size's `preventClick` prop DOES flip to false --
    // the field is actually unlocked. The failure is earlier: `openerByLabel('Size')` never finds
    // an opener at all. Poshmark's Size widget is a single Vue component whose top DOM node
    // contains BOTH the "Select Size" placeholder AND its own dropdown panel content (tabs, every
    // size option, a "Done" button) already present in the DOM at all times -- confirmed live its
    // combined textContent is 142 chars ("Select Size Standard Plus Petite ... Measurements Done"),
    // so the old `text.length < 80` cap (meant to reject a giant unrelated container, like an
    // entire form or nav flyout) rejected this legitimate single-field opener too. Category's own
    // opener happened to stay under 80 chars, which is why it worked while Size never did. Loosened
    // the check: still require < 80 chars OR the wanted word to appear within the first 20
    // characters of the normalized text -- true here ("select size..." -- "size" at index 7) and
    // for any genuine label-prefixed opener, but still rejects a huge container where the word is
    // buried deep inside unrelated content (the exact case the original cap was protecting against).
    const hit = candidates.find((c) => {
      const text = norm(c.getAttribute('aria-label') || c.textContent);
      if (!wordBoundaryHas(text, want)) return false;
      return text.length < 80 || text.indexOf(want) < 20;
    });
    if (hit) return hit;
    const labels = qa('label');
    for (const lab of labels) {
      if (wordBoundaryHas(norm(lab.textContent), want)) {
        const forId = lab.getAttribute('for');
        if (forId) { const byId = document.getElementById(forId); if (byId) return byId; }
        const inner = lab.querySelector('button, [role="button"], [role="switch"], select, [role="combobox"], div[tabindex]');
        if (inner) return inner;
        return lab;
      }
    }
    return nearestControlAfter(labelText);
  }
  // BUG FIX (this pass, live-Chrome-confirmed root cause of Size picking "Women" for a query of
  // "M"): the old fallback tier was a raw `.indexOf(want)`, so a 1-2 char size code like "M"/"S"/"L"
  // matched as a substring of ANY unrelated option text that happened to contain that letter (e.g.
  // "Women" contains "m", live-confirmed this exact collision selected "Women" -- a leftover, still-
  // open Category menu item -- instead of any real size option). Switched to wordBoundaryHas so the
  // fallback only fires when `want` appears as a whole word, never as a bare letter/substring inside
  // an unrelated word.
  // BUG FIX 2026-08-22 (P0, Patrick-directed, live-Chrome-confirmed): some Poshmark option lists
  // (live-confirmed: Condition) render a bold title line AND a separate description line inside
  // the SAME li (e.g. "Good" + "Gently used with minimal signs of wear, to note in description or
  // photos", real confirmed DOM: <li><div><div class="fw--med">Good</div><div>description...
  // </div></div></li>) -- the option's full textContent is then well over 100 chars, which both
  // defeats an exact match against the plain value AND the old 60-char-capped fallback below, so a
  // perfectly correct value like "Good" could never match at all. Poshmark's own first-child chain
  // reliably carries just the title in that shape; a plain single-line option (Category/Size leaf
  // items, e.g. `<li>Jeans</li>` or `<li><a>Men</a></li>`) has no such wrapper, so this simply
  // returns the same text it always did for those.
  function optionPrimaryText(o) {
    let node = o;
    while (node.children.length === 1) node = node.children[0];
    const label = node.children.length >= 2 ? node.children[0] : node;
    return norm(label.textContent);
  }
  function optionElByText(text) {
    const want = norm(text);
    const opts = qa('[role="option"], li[role="option"], [role="menuitem"], [role="menuitemradio"], li');
    return opts.find((o) => optionPrimaryText(o) === want) || opts.find((o) => wordBoundaryHas(optionPrimaryText(o), want) && optionPrimaryText(o).length < 60) || null;
  }

  // BUG FIX 2026-09-02 (Patrick live-shared tab, real item stuck on "Size Required"): Poshmark's
  // Standard size grid for apparel categories (live-confirmed on Men Shirts: XS/S/M/L/XL + Neck
  // sizes) renders letter-abbreviated buttons, but FindA.Sale's Item.size holds the organizer's
  // spelled-out word (e.g. "Large"). optionElByText('large') can never match a button whose whole
  // text is just "L" -- neither the exact-match branch nor the wordBoundaryHas fallback (which
  // checks whether the WANTED text appears as a whole word inside the option, backwards for a
  // want-is-longer-than-option case like this) can bridge that gap. Root cause confirmed live:
  // clicking the real Size dropdown showed exactly XS/S/M/L/XL, "Large" was never going to match
  // any of them as typed. Fix: try the value as-is first (covers numeric sizes, shoe sizes, and any
  // category where Poshmark already spells it out), and only if that fails, retry with the mapped
  // letter abbreviation for the common spelled-out apparel scale. Best-effort only -- if a given
  // category's real grid doesn't use these exact letters, this still correctly falls through to the
  // existing "could not be set, please set yourself" warning rather than guessing further.
  var POSHMARK_SIZE_ALIASES = {
    'xx small': 'XXS', 'xxsmall': 'XXS', 'x-small': 'XS', 'xsmall': 'XS', 'extra small': 'XS',
    small: 'S',
    medium: 'M',
    large: 'L',
    'x-large': 'XL', 'xlarge': 'XL', 'extra large': 'XL',
    'xx-large': 'XXL', 'xxlarge': 'XXL', 'extra extra large': 'XXL', '2x large': 'XXL', '2xl': 'XXL',
    'xxx-large': 'XXXL', 'xxxlarge': 'XXXL', 'extra extra extra large': 'XXXL', '3x large': 'XXXL', '3xl': 'XXXL',
  };
  async function fillPoshmarkSize(value) {
    if (await fillSelectLike('Size', value)) return true;
    const alias = POSHMARK_SIZE_ALIASES[norm(value)];
    if (alias) {
      console.warn('[FAS Poshmark] Size "' + value + '" did not match directly -- retrying as Poshmark\'s letter size "' + alias + '".');
      if (await fillSelectLike('Size', alias)) return true;
    }
    return false;
  }
  // React-controlled inputs ignore a plain .value=x; use the native setter then dispatch input
  // (same pattern as fas-content.js's setNativeValue).
  // BUG FIX 2026-08-22 (S-EXT-POSHMARK-PRICE-ILLEGAL-INVOCATION, P0, Patrick live-console-report):
  // real console error captured on Patrick's live tab -- '[FAS Poshmark] Field "Price" -- error
  // while filling, skipped: Illegal invocation' -- and the visible listingPrice input confirmed
  // empty on that same tab afterward. "Illegal invocation" is the exact signature of calling a
  // native accessor with a `this` receiver its own realm doesn't recognize -- plausible here since
  // this content script's own `window.HTMLInputElement.prototype` (isolated world) is a distinct
  // object identity from the one the page's real elements are branded to (MAIN world), even though
  // `instanceof`/prototype-chain checks read as matching. Title/Description/Brand use this exact
  // same function and were NOT reported failing on Price's own bad run or the earlier confirmed-
  // successful run, so this isn't a categorical "the setter never works cross-world" case -- more
  // likely intermittent (timing-dependent element identity, e.g. Vue swapping the real node in
  // right as this ran). Rather than guess further without being able to execute as the isolated-
  // world script itself (the only context that can reproduce this) to confirm which theory is
  // right, made the fallback robust either way: if the native setter throws for ANY reason, fall
  // back to a plain assignment instead of leaving the field silently unset (previously any throw
  // here left Price -- a Poshmark-required field -- permanently blank for the whole run, which is
  // very likely why this run's Next-button sequence then failed to advance and fell back to the
  // manual-review overlay). Logs a specific warning if even the fallback assignment doesn't stick,
  // so a repeat failure is diagnosable from console output alone next time.
  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
    let set = false;
    if (setter) {
      try { setter.call(el, value); set = true; } catch (e) {
        console.warn('[FAS Poshmark] setNativeValue -- native setter threw (' + (e && e.message) + '), falling back to plain assignment.');
      }
    }
    if (!set) {
      try { el.value = value; set = (el.value === String(value)); } catch (e) {
        console.warn('[FAS Poshmark] setNativeValue -- plain assignment also failed:', e && e.message);
      }
    }
    if (!set) console.warn('[FAS Poshmark] setNativeValue -- could not set value on element (both native setter and plain assignment failed or did not stick).');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return set;
  }

  // Defensive wrapper: never throws, always logs a specific skip reason. UNVERIFIED -- confirm
  // against live DOM applies to every call site below.
  async function tryFill(fieldLabel, value, fillFn) {
    if (value === undefined || value === null || value === '') return false;
    try {
      const ok = await fillFn(value);
      if (!ok) { console.warn('[FAS Poshmark] Field "' + fieldLabel + '" -- selector not found, skipped (UNVERIFIED -- confirm against live DOM).'); tWarn('field_not_set', fieldLabel + ' could not be set on the Poshmark form (field not found or value not accepted)', { field: fieldLabel }); }
      return ok;
    } catch (e) {
      console.warn('[FAS Poshmark] Field "' + fieldLabel + '" -- error while filling, skipped:', e && e.message);
      tError('field_error', fieldLabel + ' hit an error while filling and was skipped', { field: fieldLabel, error: String((e && e.message) || e).slice(0, 160) });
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

  // BUG FIX 2026-08-22 (P0, Patrick-directed, live-Chrome-confirmed root cause of Price never
  // actually filling): fieldByLabel('Price')/('Listing Price') was resolving to
  // input[data-vv-name="originalPrice"] -- a REAL Poshmark input, but a HIDDEN one (its parent div
  // has class "listing-editor__original-price--hidden", confirmed live), used for Smart Sell's
  // strikethrough original-price display, not the actual listing price. setNativeValue happily set
  // its value ("225" confirmed present in the DOM), which is exactly why this looked like it worked
  // from the extension's own side -- but the field a real seller sees and Poshmark actually submits
  // is a SEPARATE, visible sibling input, `input[data-vv-name="listingPrice"]` (confirmed live,
  // same ListingPrice Vue component, empty the whole time), which is what was actually rendering the
  // "*Required" placeholder in every screenshot. `data-vv-name` is Poshmark's own VeeValidate
  // field-binding attribute (a structural anchor, not an obfuscated class), consistent with this
  // file's "never select by CSS class" rule. Targets the real visible field directly first; falls
  // back to the old generic fieldByLabel path only if that specific attribute is ever removed/
  // renamed, so this degrades no worse than before rather than becoming a hard dependency.
  // BUG FIX 2026-08-22 (S-EXT-POSHMARK-SMARTSELL, P0, live-Chrome-confirmed on Patrick's real
  // tab): setting listingPrice auto-opens Poshmark's own "Listing Price" Smart Sell modal, which
  // blocks the rest of the page while open -- live-confirmed pickCategory() finds zero
  // interactable menu items while this modal is up, exactly matching Patrick's real-world report
  // of Category failing completely ("nothing could be selected in the picker at all") right after
  // Price filled. The modal's own close button (.modal__close-btn.simple-modal-close) does NOT
  // respond to a dispatched synthetic click sequence (confirmed live: full pointerdown/mousedown/
  // pointerup/mouseup/click dispatch had no effect) -- only a genuine OS-level trusted click
  // closes it, which this content script cannot perform. Fix, confirmed live: walk up from the
  // close button to its Vue "Modal" wrapper component (`$options.name === 'Modal'`) and call its
  // own `closeModal()` method directly -- confirmed on Patrick's real tab to close the modal
  // cleanly (offsetParent becomes null, 0x0 rect) and leave Category/Size/Color/etc. fully
  // interactable again, same technique family as the isExpaned dropdown-toggle pattern elsewhere
  // in this file (never a raw class-name click, always the real component's own state/method).
  function visibleModalCloseBtn() {
    // BUG FIX 2026-08-22 (S-EXT-POSHMARK-SMARTSELL-ROUND3, P0, live-Chrome-confirmed root cause
    // of why ROUND2's poll-based fix STILL failed on Patrick's real run): confirmed live via
    // `document.querySelectorAll('.simple-modal-close, .modal__close-btn')` that Poshmark keeps
    // MANY of these wrapper "Modal" component instances mounted in the DOM at once (11+ found
    // live), almost all with `show: false` and `offsetParent === null` -- only ONE of them is
    // ever actually open. `document.querySelector(...)` (singular) always returns the FIRST of
    // these in document order, which live-confirmed is essentially never the one that becomes
    // visible -- so both the "did it open" check and the "did it close" check in ROUND2 were
    // silently testing a permanently-hidden, unrelated modal instance the entire time, timing out
    // and no-op'ing every single run while the REAL open modal sat there untouched. Fix: always
    // query ALL matches and find the one that is actually rendered right now.
    return qa('.simple-modal-close, .modal__close-btn').find((el) => el.offsetParent !== null) || null;
  }

  async function dismissSmartSellModal() {
    const deadline1 = Date.now() + 2000;
    let closeBtn = null;
    while (Date.now() < deadline1) {
      closeBtn = visibleModalCloseBtn();
      if (closeBtn) break;
      await sleep(100);
    }
    if (!closeBtn) return; // modal never opened -- nothing to dismiss
    // BUG FIX 2026-08-22 (S-EXT-POSHMARK-ISOLATED-WORLD, P0) -- see vueOpenDropdown's comment for
    // the full root cause. This parent-walk + el.__vue__ check can never find the Modal component
    // instance from this isolated-world script (same blind spot as Category/Size/Color); routed
    // through the MAIN-world bridge instead. The click-based fallback below is unchanged.
    const modalRes = await bridgeCall('closeVisibleModal', { el: closeBtn });
    console.log('[FAS Poshmark][catdbg] bridge closeVisibleModal result=', JSON.stringify(modalRes));
    const deadline2 = Date.now() + 1500;
    while (Date.now() < deadline2) {
      if (!visibleModalCloseBtn()) return; // genuinely closed -- no visible modal instance left
      await sleep(100);
    }
    // Vue method either wasn't found or didn't close it in time -- last-resort fallback, known
    // unreliable for this specific element, but harmless to attempt.
    const stillOpen = visibleModalCloseBtn();
    if (stillOpen) {
      realClick(stillOpen.closest('button') || stillOpen);
      await sleep(250);
    }
  }

  async function fillPoshmarkPrice(value) {
    // BUG FIX 2026-08-31 (Patrick live report, live-DOM-confirmed): was a single synchronous
    // lookup -- see waitForSelector's own comment above for the full root cause. Now polls up to
    // 3s, same headroom class as this file's other per-field waits.
    const el = await waitForSelector(() => document.querySelector('input[data-vv-name="listingPrice"]') || fieldByLabel('Price') || fieldByLabel('Listing Price'), 3000);
    if (!el) return false;
    el.focus();
    // BUG FIX 2026-08-22 (S-EXT-POSHMARK-PRICE-ILLEGAL-INVOCATION): this used to ignore
    // setNativeValue's success/failure entirely and always return true, so a failed fill (the
    // "Illegal invocation" case) was reported to tryFill as a SUCCESS -- no warning was logged for
    // Price specifically at the point it actually mattered, and dismissSmartSellModal() ran anyway
    // even though there was no modal to dismiss (nothing had actually changed the price). Now
    // checks the real DOM value after the fact -- Poshmark's own VeeValidate binding can still
    // reformat/reject what was typed, so re-reading el.value is a more honest success signal than
    // trusting setNativeValue's own return alone.
    const set = setNativeValue(el, String(value));
    await sleep(150);
    const stuck = set && el.value !== '' && el.value != null;
    if (stuck) await dismissSmartSellModal();
    return stuck;
  }

  // Autocomplete field (Brand): type, wait for suggestions, click the best match. Falls back to
  // Poshmark's own "add custom brand" action if present (UNVERIFIED -- exact wording/selector for
  // that action has never been observed live); otherwise logs and skips rather than leaving a
  // half-typed value in the field.
  // BUG FIX 2026-08-29 (round 7, S-EXT-POSHMARK-BRAND-TIMING, Patrick-directed root cause): the
  // fixed sleep(700) below was already flagged UNVERIFIED as a best-effort guess. Patrick pointed
  // out fas-content.js already solved this exact class of bug with a poll-based waitFor() backed
  // by a MutationObserver (used throughout that file instead of guessing a fixed delay), and
  // fas-mercari.js has the same idiom via waitForSelector(). This file has no equivalent generic
  // by-text poll helper (waitForMenuItems() nearby is filter-based, built for menu item LISTS, not
  // a single by-text match with optionElByText()'s exact/word-boundary fallback), so a small local
  // poll is added here instead of reusing that one. Same fix philosophy: poll for the suggestion
  // to actually appear (checked every ~180ms up to 2.5s) instead of one fixed sleep then a single
  // synchronous check, which races Poshmark's real async suggestion-list render latency. TIMING fix
  // only -- optionElByText()'s own matching logic is unchanged. The "add custom brand" fallback
  // search and the final give-up logging below are unchanged, just now gated behind the poll's
  // result instead of the old fixed-sleep-then-check.
  async function waitForOptionByText(value, maxWaitMs) {
    const start = Date.now();
    while (true) {
      const match = optionElByText(value);
      if (match) return match;
      if (Date.now() - start >= maxWaitMs) return null;
      await sleep(180);
    }
  }
  // BUG FIX 2026-08-29 (S-EXT-POSHMARK-BRAND-FIELD-NOT-FOUND, Patrick live-console-report:
  // '[FAS Poshmark] Field "Brand" -- selector not found, skipped'): fieldByLabel/nearestControlAfter
  // is a single one-shot synchronous DOM query with no retry -- and Brand (see fillListing's call
  // order) is filled IMMEDIATELY after pickCategory() returns, which just spent several seconds
  // opening/closing Category's dropdown and drilling through department/leaf clicks, each
  // triggering its own Vue re-render, with no settle pause added before Brand's own lookup runs.
  // This is the same class of cross-field SPA-hydration race already found and fixed elsewhere in
  // this file (see pickCategory's own S-EXT-POSHMARK-CATEGORY-STALE-STATE / -SMARTSELL comments and
  // waitForFormReady's comment) -- but unlike those, only Brand's SUGGESTION-list lookup was ever
  // given poll-based robustness (waitForOptionByText, added round 7); the field-discovery step
  // itself never was. Ported the same small-poll idiom one step earlier: retry fieldByLabel every
  // ~150ms for up to 1.5s instead of one synchronous check taken right after Category's DOM churn.
  // Concrete, code-read evidence (call-order + one-shot-query-after-heavy-churn), not a guess --
  // still UNVERIFIED against a live account whether this specific report reproduces from exactly
  // this cause, since no live re-test confirmed it this session.
  async function waitForFieldByLabel(labelText, maxWaitMs) {
    const start = Date.now();
    while (true) {
      const el = fieldByLabel(labelText);
      if (el) return el;
      if (Date.now() - start >= maxWaitMs) return null;
      await sleep(150);
    }
  }
  // 1.0.69 (2026-10-27, live-verified in Patrick's Chrome on poshmark.com/create-listing): the Brand input is
  // POSH_BRAND_INPUT_SEL and its suggestions render as POSH_BRAND_SUGGESTION_SEL. Brands Poshmark does not know ("Mugig",
  // "D'Addario") show no suggestions and there is NO "add custom brand" control: the typed text stays in the input after
  // Tab/blur and Poshmark publishes it as a custom brand (confirmed on live listings via /vm-rest/posts: brand "United
  // Artists Records" / "Janus Records" with no brand_id). So: only an EXACT (case-insensitive) suggestion is clicked, never
  // a partial one ("Dunlop" for "Jim Dunlop"); otherwise the field is blurred and, if the typed brand is still there, it
  // counts as set. Only a value that did not stick is reported as not set.
  const POSH_BRAND_INPUT_SEL = '[data-et-name="listingEditorBrandSection"] input[placeholder="Enter the Brand/Designer"]';
  const POSH_BRAND_SUGGESTION_SEL = 'ul[data-test="dropdown_menu_list"] li.dropdown__menu__item a.dropdown__link';
  function poshBrandNorm(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase(); }
  // Index of the suggestion whose whole text equals the brand (case and spacing ignored), else -1. Pure.
  function poshBrandExactIndex(texts, value) {
    const want = poshBrandNorm(value);
    if (!want || !Array.isArray(texts)) return -1;
    for (let i = 0; i < texts.length; i++) { if (poshBrandNorm(texts[i]) === want) return i; }
    return -1;
  }
  // True when the input still holds the brand after blur, i.e. Poshmark kept it as a custom brand. Pure.
  function poshBrandValueStuck(inputValue, value) {
    const want = poshBrandNorm(value);
    return !!want && poshBrandNorm(inputValue) === want;
  }
  async function waitForBrandInput(labelText, maxWaitMs) {
    const start = Date.now();
    while (true) {
      const live = qa(POSH_BRAND_INPUT_SEL).find((e) => e.offsetParent !== null) || document.querySelector(POSH_BRAND_INPUT_SEL);
      const el = live || fieldByLabel(labelText);
      if (el) return el;
      if (Date.now() - start >= maxWaitMs) return null;
      await sleep(150);
    }
  }
  function brandSuggestionEls() {
    const live = qa(POSH_BRAND_SUGGESTION_SEL).filter((e) => e.offsetParent !== null);
    if (live.length) return live;
    return qa('[role="option"], [role="menuitem"], [role="menuitemradio"]').filter((e) => e.offsetParent !== null);
  }
  async function waitForBrandSuggestion(value, maxWaitMs) {
    const start = Date.now();
    while (true) {
      const els = brandSuggestionEls();
      const i = poshBrandExactIndex(els.map((e) => e.textContent), value);
      if (i >= 0) return els[i];
      if (Date.now() - start >= maxWaitMs) return null;
      await sleep(180);
    }
  }
  function blurBrandInput(el) {
    try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) { /* ignore */ }
    try { el.blur(); } catch (e) { /* ignore */ }
    try { el.dispatchEvent(new FocusEvent('blur')); el.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); } catch (e) { /* ignore */ }
  }
  async function fillAutocomplete(labelText, value) {
    const el = await waitForBrandInput(labelText, 1500);
    if (!el) return false;
    el.focus();
    setNativeValue(el, String(value));
    const match = await waitForBrandSuggestion(value, 2500);
    if (match) { realClick(match); await sleep(200); return true; }
    // No exact suggestion: leave the typed text as a custom brand (Poshmark has no "add custom" control) and check it stuck.
    blurBrandInput(el);
    await sleep(300);
    if (poshBrandValueStuck(el.value, value)) {
      tOk('Brand set as a custom brand (Poshmark had no suggestion)', { brand: String(value).slice(0, 40) });
      return true;
    }
    console.warn('[FAS Poshmark] Brand "' + value + '" had no exact suggestion and the typed text did not stay in the field -- left unset.');
    tWarn('brand_not_kept', 'Typed the brand "' + String(value).slice(0, 40) + '" but Poshmark did not keep it in the Brand field', { brand: String(value).slice(0, 40), now: String(el.value || '').slice(0, 40) });
    return false;
  }

  // BUG FIX 2026-08-22 (S-EXT-POSHMARK-ISOLATED-WORLD, P0, live-Chrome-confirmed root cause of
  // Category/Size/Color ALL failing to open on Patrick's real installed extension, despite every
  // test performed THIS SESSION succeeding): a diagnostic log added directly to this file and
  // captured from Patrick's real browser console confirmed `opener.__vue__` reads as `undefined`
  // inside this content script's real, installed execution --
  // `[FAS Poshmark][catdbg] opener.__vue__ typeof= undefined hasIsExpaned= false`. Root cause:
  // Chrome content scripts run in an ISOLATED JS world that shares the DOM with the page but NOT
  // custom JS properties/objects the page's own scripts attach to DOM elements (this file's
  // manifest.json entry had no "world" key, so it defaulted to ISOLATED). Poshmark's own Vue 2
  // runtime attaches `el.__vue__` from the PAGE's MAIN world -- invisible from here. Every test
  // performed this session used Chrome DevTools/CDP script injection, which runs in MAIN world
  // (where __vue__ IS visible) -- exactly why those tests always succeeded while the real
  // installed extension never could. Fix: fas-poshmark-bridge.js is a companion script declared
  // in manifest.json with "world": "MAIN" on the same match pattern -- it runs in the page's own
  // JS world (where __vue__ is visible) and relays results back via a CustomEvent request/
  // response pair on `window`.
  //
  // BUG FIX 2026-08-22 ROUND 2 (S-EXT-POSHMARK-BRIDGE-ELEMENT-PASSING, P0, live-Chrome-confirmed
  // via direct diagnostic listeners installed on Patrick's real tab, not a guess): the comment
  // above originally claimed "DOM element references cross the isolated/MAIN world boundary fine"
  // -- that was WRONG. Confirmed live: a bridge call with an empty payload (`getCatalogCommitState`,
  // `{}`) round-tripped perfectly, while every call that put a live DOM element in `payload.el`
  // (`openDropdown`/`closeDropdown`/`closeVisibleModal`) arrived at the MAIN-world listener with
  // `event.detail === null` -- the ENTIRE detail silently wiped, not merely the element field --
  // so the bridge's handler saw `action: undefined` and its error response never matched the
  // waiting requestId, timing out every single time. Chrome's cross-world CustomEvent delivery
  // appears to require detail to be plain, structured-clone-compatible data; a live DOM Element
  // reference breaks that silently instead of throwing. Fix: never put a DOM element in the event
  // detail at all. Instead, stamp the target element with a temporary, unique marker ATTRIBUTE
  // (plain DOM state, genuinely shared across worlds -- unlike a JS object reference) and send
  // only the marker STRING through the bridge; the MAIN-world side re-finds the exact same live
  // element via `document.querySelector` on that marker. The marker attribute is removed again
  // once the response comes back (or on timeout) so nothing is left behind on Poshmark's real DOM.
  function bridgeCall(action, payload, timeoutMs) {
    return new Promise((resolve) => {
      const requestId = 'fas-' + Date.now() + '-' + Math.random().toString(36).slice(2);
      let done = false;
      let markerEl = null;
      let markerAttr = null;
      const sendPayload = {};
      if (payload) {
        for (const key in payload) {
          if (key === 'el') continue;
          sendPayload[key] = payload[key];
        }
        if (payload.el) {
          markerEl = payload.el;
          markerAttr = 'fas-bm-' + requestId;
          markerEl.setAttribute('data-fas-bridge-marker', markerAttr);
          sendPayload.elMarker = markerAttr;
        }
      }
      function cleanupMarker() {
        if (markerEl) {
          try { markerEl.removeAttribute('data-fas-bridge-marker'); } catch (e) { /* element may be gone -- fine */ }
        }
      }
      const timeout = setTimeout(() => {
        if (done) return;
        done = true;
        window.removeEventListener('fas-poshmark-vue-response', onResponse);
        cleanupMarker();
        resolve({ ok: false, error: 'bridge-timeout' });
      }, timeoutMs || 1500);
      function onResponse(e) {
        const detail = (e && e.detail) || {};
        if (detail.requestId !== requestId) return;
        if (done) return;
        done = true;
        clearTimeout(timeout);
        window.removeEventListener('fas-poshmark-vue-response', onResponse);
        cleanupMarker();
        resolve(Object.assign({ ok: true }, detail.result));
      }
      window.addEventListener('fas-poshmark-vue-response', onResponse);
      window.dispatchEvent(new CustomEvent('fas-poshmark-vue-request', { detail: { requestId: requestId, action: action, payload: sendPayload } }));
    });
  }

  // Opens Poshmark's custom Vue dropdown via the MAIN-world bridge above (the ONLY way this
  // isolated-world script can actually flip the component's `isExpaned` state). Falls back to
  // realClick() if the bridge can't confirm it opened -- matches this file's prior fallback shape,
  // though realClick was previously confirmed NOT to open this specific dropdown on its own (see
  // the ORIGINAL NOTE on openerByLabel above); kept only as a harmless last resort.
  async function vueOpenDropdown(opener) {
    const res = await bridgeCall('openDropdown', { el: opener });
    console.log('[FAS Poshmark][catdbg] bridge openDropdown result=', JSON.stringify(res));
    if (!res || !res.opened) {
      realClick(opener);
    }
  }

  // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed root cause of "Poshmark chose the
  // wrong color"): Color is NOT the same widget shape as Size/Category at all -- confirmed live
  // its "opener" has no role/tabindex/button semantics openerByLabel's candidate scan requires, so
  // fillSelectLike's generic path could never reliably find or fill it (any prior fill was
  // whatever nearestControlAfter's fallback happened to grab). Poshmark's real Color widget
  // (structurally: SECTION > .listing-editor__subsection > .dropdown > [chip-summary-row,
  // tile-grid]) pre-selects a default swatch ("Red", confirmed live on a fresh listing) BEFORE
  // this extension touches anything, and clicking a target color ADDS to that default instead of
  // replacing it (live-confirmed: clicking "Pink" then "Done" left BOTH "Red" and "Pink" selected,
  // shown as the chip-summary "RedPink") -- the exact class of pre-suggestion-stacking bug already
  // found and fixed on Vinted's Color/Material this session. Each currently-selected color is its
  // own separate leaf element inside the chip-summary row (confirmed live: ["Red","Pink"], not one
  // opaque concatenated string), so the pre-existing selections can be read cleanly and toggled off
  // one by one before picking the real target.
  function findPoshmarkColorSection() {
    const helper = qa('*').find((el) => el.children.length === 0 && /select up to \d+ colors?/i.test(norm(el.textContent)) && el.offsetParent !== null);
    if (!helper) return null;
    let anc = helper;
    for (let i = 0; i < 6 && anc; i++) {
      if (anc.tagName === 'SECTION') return anc;
      anc = anc.parentElement;
    }
    return null;
  }
  // Each color tile's real label lives in a nested <span> (not a direct text-node child of the
  // <li> -- live-confirmed: <li><div><a class="color__circle--large"><i class="checkmark"/></a>
  // <span>Red</span></div></li>). A tile is "selected" when its <a> contains an
  // <i class="checkmark"> element at all (live-confirmed: present only on the pre-selected "Red"
  // tile on a fresh load, absent -- not just hidden -- on every other tile).
  function poshmarkColorTileText(li) {
    const span = li.querySelector('span');
    return span ? span.textContent.trim() : '';
  }
  function poshmarkColorTileSelected(li) {
    return !!li.querySelector('i.checkmark');
  }
  // The color dropdown is the same Vue "Dropdown" component (data key "isExpaned") already used
  // successfully for Size -- open/close it the same way instead of relying on realClick timing or
  // the "Done" button, which is live-confirmed to render at a genuine 0x0 rect (an ancestor
  // `.dropdown__menu` collapses to height:0 while still containing real, clickable tiles) and so
  // cannot be reliably clicked by coordinate. `.dropdown__menu`'s own `display` (none <-> block) is
  // the real, live-confirmed open/closed signal -- NOT the tile-grid element's offsetParent, which
  // stays non-null (a separate 0-height sibling) even while the menu is genuinely closed.
  function poshmarkColorPanelOpen(dropdown) {
    const menuEl = dropdown.querySelector('.dropdown__menu');
    if (!menuEl) return false;
    return getComputedStyle(menuEl).display !== 'none';
  }
  // FEATURE 2026-08-22 (S-EXT-POSHMARK-COLOR-FALLBACK, Patrick-directed: "guess and report", same
  // philosophy as the Category department default): Poshmark's real Color picker only offers 15
  // fixed swatches (Red/Pink/Orange/Yellow/Green/Blue/Purple/Gold/Silver/Black/Gray/White/Cream/
  // Brown/Tan, live-confirmed) -- a descriptive value like "Neon Green" or "Hot Pink" has no exact
  // match. First tries to pull a real swatch word out of the value itself (handles the common case
  // of a compound/descriptive color name); if truly no swatch word is present at all (e.g. a bare
  // "Neon" with no base color), falls back to "Black" as the most common, safest neutral default --
  // NOT invented at random, always reported in the run summary either way (see fillListing's use of
  // this), unlike Size which is never guessed (see fillListing's own comment on that distinction).
  function mapPoshmarkColorFallback(value) {
    const known = ['red', 'pink', 'orange', 'yellow', 'green', 'blue', 'purple', 'gold', 'silver', 'black', 'gray', 'white', 'cream', 'brown', 'tan'];
    const v = norm(value);
    for (const k of known) { if (wordBoundaryHas(v, k)) return k; }
    return 'black';
  }
  async function fillPoshmarkColor(value) {
    const section = findPoshmarkColorSection();
    if (!section) return false;
    const dropdown = section.querySelector('.dropdown');
    if (!dropdown || dropdown.children.length < 2) return false;
    const chipRow = dropdown.children[0];
    const tileGrid = dropdown.children[1];
    // BUG FIX 2026-08-22 (S-EXT-POSHMARK-ISOLATED-WORLD, P0) -- see vueOpenDropdown's comment
    // above for the full root cause. `dropdown.__vue__` is invisible from this isolated-world
    // script; routed through the same MAIN-world bridge used for Category/Size.
    if (!poshmarkColorPanelOpen(dropdown)) {
      const openRes = await bridgeCall('openDropdown', { el: dropdown });
      console.log('[FAS Poshmark][catdbg] color bridge openDropdown result=', JSON.stringify(openRes));
      if (!openRes || !openRes.opened) realClick(chipRow.querySelector('[data-et-name="color"]') || chipRow);
      await sleep(400);
    }
    if (!poshmarkColorPanelOpen(dropdown)) {
      console.warn('[FAS Poshmark] Color panel did not open -- left unset.');
      return false;
    }
    const tiles = Array.from(tileGrid.querySelectorAll('li'));
    // Poshmark pre-selects a default swatch ("Red", confirmed live on a fresh listing) BEFORE this
    // extension touches anything, and clicking a target color ADDS to that default instead of
    // replacing it (live-confirmed: clicking "Pink" left BOTH "Red" and "Pink" selected, shown as
    // chip-summary "RedPink") -- the same pre-suggestion-stacking bug already found and fixed on
    // Vinted's Color/Material this session. Deselect every pre-existing tile that isn't the target
    // (toggle-click removes it, live-confirmed) before picking the real target.
    const want = norm(value);
    const preSelectedTiles = tiles.filter(poshmarkColorTileSelected);
    for (const stale of preSelectedTiles) {
      if (norm(poshmarkColorTileText(stale)) === want) continue;
      realClick(stale);
      await sleep(200);
    }
    const stillSelected = tiles.filter(poshmarkColorTileSelected).map(poshmarkColorTileText);
    const alreadyOn = stillSelected.some((t) => norm(t) === want);
    let target = null;
    if (!alreadyOn) {
      target = bestScoringOption(tiles.filter((li) => poshmarkColorTileText(li)), value);
      if (target) { realClick(target); await sleep(200); }
      else {
        console.warn('[FAS Poshmark] Color "' + value + '" -- no matching swatch found among Poshmark\'s real options (UNVERIFIED) -- left unset.');
      }
    }
    // Close via the same MAIN-world bridge used to open -- live-confirmed (pre-isolated-world-fix)
    // this closes the panel reliably (menuEl display flips to "none"), unlike the broken 0x0
    // "Done" button.
    await bridgeCall('closeDropdown', { el: dropdown });
    await sleep(300);
    return !!target || alreadyOn;
  }

  // Structured select (Size, Color): open the field, click the matching option. UNVERIFIED
  // whether these render as native <select> or a custom listbox -- tries both.
  async function fillSelectLike(labelText, value) {
    const native = fieldByLabel(labelText);
    if (native && native.tagName === 'SELECT') {
      const opt = Array.from(native.options).find((o) => norm(o.textContent) === norm(value) || norm(o.textContent).indexOf(norm(value)) !== -1);
      if (!opt) return false;
      native.value = opt.value;
      native.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    const opener = openerByLabel(labelText);
    if (!opener) return false;
    await vueOpenDropdown(opener);
    await sleep(350);
    const opt = optionElByText(value);
    if (!opt) return false;
    realClick(opt);
    await sleep(200);
    return true;
  }

  // BUG FIX 2026-08-20 (S-EXT-BATCH-9, P0, live-Chrome-confirmed): the version below this comment
  // replaces one that called optionElByText(categoryText) with the FULL, unsegmented, colon-
  // delimited categoryText (e.g. "Clothing, Shoes & Accessories:men:men's Clothing:activewear:
  // tracksuits & Sets") against Poshmark's real option list on every level -- that whole literal
  // string (colons included) can never equal or substring-match any real Poshmark option text, so
  // opt was always null on the very first iteration and Category silently stayed unset on every
  // real item (live-confirmed: Category field still read "Select Category" after a full fill run
  // that otherwise completed and reached the review overlay). This is the SAME class of bug already
  // root-caused and fixed on fas-grailed.js's pickCategory this session -- ported the same fix here:
  // split into segments, try every not-yet-consumed segment at each picker level (not just the next
  // one positionally), score matches by shared whole words (falling back to a substring tier for
  // compound words like "menswear" containing "men"), exclude segment 0 (FindA.Sale's generic
  // eBay-style top-level umbrella -- always present on clothing items and prone to colliding with an
  // unrelated leaf option that happens to share a word with it, e.g. "Accessories"), and verify the
  // opener's own displayed text actually changed before calling it committed rather than trusting an
  // internal "something got clicked" flag alone.
  // BUG FIX 2026-08-20 (S-EXT-BATCH-10, P0, live-Chrome-confirmed on fas-vinted.js's identical
  // scoring formula): flat overlap-count scoring (one point per shared whole word, shorter text
  // breaking ties) live-confirmed picking the WRONG option for a real query -- see fas-vinted.js's
  // bestScoringOption comment for the full live example ("tracksuits & sets" wrongly scored "Sets"
  // above "Tracksuits" purely for being shorter). Ported the same position-weighted fix here: each
  // matched word is weighted by its position in the query (earlier = more significant) instead of
  // counted flatly, since FindA.Sale's category segments consistently put the specific term first
  // and a broader catch-all after.
  // BUG FIX (this pass, live-Chrome-confirmed root cause of Category department picking "Men" for
  // a query of "Women's"): the subOverlap fallback tier did `tw.indexOf(w) !== -1 || w.indexOf(tw)
  // !== -1` -- a raw substring test with no word-boundary check. "Men" is a literal substring of
  // "Women's" (wo-MEN-'s), so a query for "Women's" scored a match against the unrelated department
  // "Men" via this tier, and since the tier's score REWARDS shorter matched text (subOverlap*10 -
  // text.length), "Men" (len 3, score 7) beat "Women" (len 5, score 5) even though "Women" is the
  // semantically correct match reached only via the (bugged) substring path since the apostrophe in
  // "women's" prevented the exact-word weighted tier above from ever firing. Fixed by requiring
  // whole-word containment (wordBoundaryHas) in the fallback tier instead of a bare substring test,
  // so "men" can never match merely because it's spelled inside "women".
  function scoreMatch(text, want) {
    if (text === want) return 100000;
    // BUG FIX 2026-08-22 (S-EXT-POSHMARK-SMARTSELL, P0, live-Chrome-confirmed root cause of
    // "Poshmark picked the wrong category" -- e.g. "Tracksuits & Sets" resolving to "Bath & Body"):
    // .split(' ').filter(Boolean) kept a bare "&" as its own "word" token. The weighted whole-word
    // branch below then scored ANY two category names that both merely CONTAIN an ampersand as a
    // 100-point exact-word match (textWords.indexOf('&') !== -1 is true for "Bath & Body",
    // "Jackets & Coats", "Pants & Jumpsuits", "Intimates & Sleepwear" -- basically every ampersand-
    // joined Poshmark category name) -- live-confirmed: scoreMatch('bath & body', 'tracksuits & sets')
    // returned 199.89 (a pure "&"-token match) while sharing zero real semantic content, and beat
    // every other candidate including the correct null-score "no match" outcome. Filtering to only
    // tokens containing a letter or digit (mirrors the length>=3 guard already used two lines down
    // in the subOverlap branch, which was never affected by this bug) removes the bare punctuation
    // token from consideration in BOTH branches without changing any real word-matching behavior.
    const wantWords = want.split(' ').filter((w) => /[a-z0-9]/.test(w));
    const textWords = text.split(' ').filter((w) => /[a-z0-9]/.test(w));
    let weighted = 0;
    for (let i = 0; i < wantWords.length; i++) {
      if (textWords.indexOf(wantWords[i]) !== -1) weighted += (wantWords.length - i) * 100;
    }
    if (weighted > 0) return weighted - text.length * 0.01;
    const subOverlap = wantWords.filter((w) => w.length >= 3 && textWords.some((tw) => tw.length >= 3 && (wordBoundaryHas(tw, w) || wordBoundaryHas(w, tw)))).length;
    if (subOverlap === 0) return null;
    return subOverlap * 10 - text.length;
  }
  function bestScoringOption(options, wantText) {
    const want = norm(wantText);
    let best = null, bestScore = -1;
    for (const opt of options) {
      const text = norm(opt.textContent);
      if (!text) continue;
      const score = scoreMatch(text, want);
      if (score === null) continue;
      if (score > bestScore) { bestScore = score; best = opt; }
    }
    return best;
  }
  // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed): pickCategory only ever received
  // item.category -- the clean single leaf name (e.g. "Tracksuits & Sets", see
  // extensionController.ts's `category: it.ebayCategoryName || it.category`) -- with no gender info
  // at all. Live-confirmed Poshmark's REAL top-level Category menu is NOT a leaf-name search at
  // all: it's exactly 7 department buttons (All Categories/Women/Men/Kids/Home/Pets/Electronics),
  // and "Tracksuits & Sets" shares no word with any of them, so bestScoringOption correctly found
  // no match and the whole picker aborted at level 0 -- Category was NEVER actually selected on any
  // real run, which is exactly why Poshmark's own Size field then legitimately refused with
  // "Please select the category first" (a real validation message, not a bug on Poshmark's end).
  // Ported the same genderHint approach fas-mercari.js's pickCategory already uses successfully:
  // item.categoryBreadcrumb (the legacy full breadcrumb, see extensionController.ts's
  // `categoryBreadcrumb: it.category`) carries a standalone "Men"/"Women"/"Kids" segment on a real
  // eBay-taxonomy-style breadcrumb -- used to click the correct top-level department FIRST, before
  // falling through to the existing leaf-name scoring for the levels underneath it.
  // BUG FIX 2026-08-22 (P0, Patrick-directed): last-resort fallback when pickCategory's normal
  // scored matching never commits a real category -- Size, Color, and Condition are all locked
  // behind a committed category on Poshmark's own form ("Please select the category first" is a
  // real Poshmark validation message, not a bug on their end), so leaving Category unset silently
  // blocks every field gated behind it. Poshmark has a real "Other" option at multiple levels of
  // its category picker (Patrick, 2026-08-22) -- walks forward from wherever the picker is
  // currently sitting open, clicking any visible "Other" option and re-checking Poshmark's own
  // ListingEditorCatalog Vue state after each click, up to maxLevels deep. UNVERIFIED against a
  // live account -- confirm the "Other" option actually exists at the levels this reaches.
  // BUG FIX 2026-08-22 (P0, Patrick-directed, live-Chrome-confirmed root cause of Category/Size/
  // Color all coming back completely unset on a REAL fillListing() run, despite this exact
  // pickCategory logic succeeding every time when called in isolation): the fixed sleep(300)/
  // sleep(400) windows below assume Vue has already re-rendered the dropdown's option list into the
  // DOM by the time this queries for it. Live-confirmed: run pickCategory() alone on a freshly
  // loaded, idle page and it works every time; run the exact same call as part of the real
  // fillListing() sequence (right after Title/Description/Price were just filled moments earlier,
  // each via setNativeValue + dispatched events that also trigger their own Vue re-renders) and the
  // SAME item list a moment later, and the dropdown items are consistently gone by the item-picker
  // stage -- Category, Size, and Color end up completely unset with nothing to fall back on. Same
  // class of cross-platform SPA-hydration timing race already found and fixed on Mercari/Vinted
  // (see waitForFormReady()'s comment in fas-mercari.js). Fix: poll for the item list actually being
  // non-empty (up to ~1.5s, checked every 100ms) instead of trusting one fixed sleep to be long
  // enough -- costs nothing extra when Vue is already fast (returns on the first non-empty check),
  // only helps under real load.
  async function waitForMenuItems(filterFn, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let items = [];
    while (Date.now() < deadline) {
      items = qa('[role="menuitem"], [role="menuitemradio"], [role="option"], li').filter(filterFn);
      if (items.length) return items;
      await sleep(100);
    }
    return items;
  }
  async function pickOtherFallback(maxLevels) {
    for (let level = 0; level < maxLevels; level++) {
      const items = await waitForMenuItems((el) => el.offsetParent !== null, 1500);
      console.log('[FAS Poshmark][catdbg] otherFallback level', level, 'items (' + items.length + '):', items.map((el) => norm(el.textContent)));
      if (!items.length) break;
      const other = items.find((el) => wordBoundaryHas(norm(el.textContent), 'other') && norm(el.textContent).length < 40);
      console.log('[FAS Poshmark][catdbg] otherFallback level', level, 'otherFound=', !!other);
      if (!other) break;
      realClick(other);
      await sleep(350);
      // BUG FIX 2026-08-22 (S-EXT-POSHMARK-ISOLATED-WORLD, P0) -- see vueOpenDropdown's comment
      // for the full root cause. This qa('*') + el.__vue__ walk can never find a real Vue
      // instance from this isolated-world script; routed through the MAIN-world bridge instead.
      const catalogState = await bridgeCall('getCatalogCommitState', {});
      const committedNow = !!(catalogState && catalogState.committed);
      console.log('[FAS Poshmark][catdbg] otherFallback level', level, 'catalogFound=', !!(catalogState && catalogState.catalogFound), 'committedNow=', committedNow);
      if (committedNow) return true;
    }
    return false;
  }
  // ================================================================================================
  // 2026-10-05 (S-EXT-POSHMARK-CATEGORY-MAP): FindA.Sale's backend now resolves each item to a REAL
  // Poshmark category path (packages/backend/src/config/poshmarkCategoryMap.ts +
  // services/poshmarkCategoryResolver.ts) and ships it on the item as poshmarkCategoryId /
  // poshmarkCategoryPath ("Department > Category > Sub-category") / poshmarkCategorySource. Root cause
  // this fixes: pickCategory() below only ever had the free-text category to fuzzy-match with, so
  // department and leaf were guessed by word overlap. The mapped path is tried FIRST and ONLY accepts a
  // picker row whose whole text equals the title at that level EXACTLY; any miss, ambiguity or error closes
  // the picker and returns false, and the existing logic in pickCategory() runs completely unchanged.
  // An item without poshmarkCategoryPath (older backend, or the resolver had no safe answer) never enters
  // this path at all.
  // ================================================================================================
  function poshmarkMappedPathParts(item) {
    return String((item && item.poshmarkCategoryPath) || '').split('>').map((x) => x.trim()).filter(Boolean);
  }
  // The single picker row whose WHOLE visible text is exactly `title`; null when there is none or more than
  // one distinct row (never guesses). Rows nested inside one another (an <li> wrapping a role="menuitem")
  // count as one row, the outermost.
  function poshmarkExactRow(items, title) {
    const want = norm(title);
    if (!want) return null;
    const hits = items.filter((el) => norm(el.textContent) === want);
    if (!hits.length) return null;
    const top = hits.filter((el) => !hits.some((o) => o !== el && o.contains(el)));
    return top.length === 1 ? top[0] : null;
  }
  // Polls (the picker re-renders after every click, so the previous level's rows can linger for a moment)
  // until exactly one row matches the title, or the timeout passes.
  async function waitForPoshmarkExactRow(title, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const items = qa('[role="menuitem"], [role="menuitemradio"], [role="option"], li').filter((el) => el.offsetParent !== null && norm(el.textContent) !== 'all categories');
      const row = poshmarkExactRow(items, title);
      if (row) return row;
      await sleep(100);
    }
    return null;
  }
  // 1.0.91: the VALUE a dropdown control shows, without its own option panel. Poshmark keeps the open/closed panel inside the
  // control (live 2026-11-08: the Category control's text was "home office all categories home accents art bath bedding ...",
  // the selected value followed by every row of the panel), so reading textContent compared the leaf against the panel.
  function poshmarkControlValueText(el) {
    if (!el) return '';
    let clone;
    try { clone = el.cloneNode(true); } catch (e) { return norm(el.textContent); }
    const panelSel = '[role="menu"], [role="listbox"], [role="menuitem"], [role="option"], ul, ol, li, [data-test="dropdown-content"], [data-test="dropdown-menu"], [data-test*="dropdown-list"]';
    try { Array.from(clone.querySelectorAll(panelSel)).forEach((n) => { if (n.parentNode) n.parentNode.removeChild(n); }); } catch (e) { /* keep the clone as is */ }
    return norm(clone.textContent).replace(/\ball categories\b/g, ' ').replace(/\s+/g, ' ').trim();
  }
  // Pure. Where the selected leaf can be seen: the Category control's value, the Subcategory control's value, or the names
  // Poshmark's own catalog state reports. Returns the first source that shows it, or null.
  function poshmarkLeafShownIn(leaf, sources) {
    const want = norm(leaf);
    if (!want) return null;
    for (const src of sources) {
      if (!src) continue;
      const vals = Array.isArray(src.values) ? src.values : [src.value];
      if (vals.some((v) => norm(v) === want || norm(v).indexOf(want) !== -1)) return src.name;
    }
    return null;
  }
  // Clicks the leaf in the separate "Subcategory" dropdown (exact row title only). Used when Category committed the
  // department and category but the sub-category does not show anywhere. Returns true when a row was clicked.
  async function pickPoshmarkSubcategoryLeaf(leaf) {
    const sub = openerByLabel('Subcategory');
    if (!sub) return false;
    let clicked = false;
    try {
      await vueOpenDropdown(sub);
      await sleep(400);
      const row = await waitForPoshmarkExactRow(leaf, 1500);
      if (row) { realClick(row); clicked = true; await sleep(350); }
    } catch (e) { clicked = false; }
    try {
      const closeRes = await bridgeCall('closeDropdown', { el: sub });
      if (!closeRes || !closeRes.closed) realClick(sub);
      await sleep(250);
    } catch (e) { /* best-effort */ }
    return clicked;
  }
  async function poshmarkLeafSources() {
    const st = await bridgeCall('getCatalogCommitState', {});
    const cat = openerByLabel('Category');
    const sub = openerByLabel('Subcategory');
    return {
      sources: [
        { name: 'category-control', value: poshmarkControlValueText(cat) },
        { name: 'subcategory-control', value: sub && sub !== cat ? poshmarkControlValueText(sub) : '' },
        { name: 'catalog-state', values: st && Array.isArray(st.selectedNames) ? st.selectedNames : [] },
      ],
      shown: poshmarkControlValueText(cat),
    };
  }
  async function pickMappedPoshmarkCategory(item) {
    const parts = poshmarkMappedPathParts(item);
    // A real Poshmark path is Department > Category (> Sub-category): anything else is not trusted.
    if (parts.length < 2 || parts.length > 3) return false;
    const leaf = parts[parts.length - 1];
    const outcome = { id: item.poshmarkCategoryId || null, path: item.poshmarkCategoryPath, source: item.poshmarkCategorySource || null, result: 'unknown', at: Date.now() };
    const persist = () => { try { chrome.storage.local.set({ fasPoshmarkLastCategoryMap: outcome }); } catch (e) { /* best-effort diagnostic */ } };
    console.log('[FAS Poshmark] Category mapped by FindA.Sale: "' + item.poshmarkCategoryPath + '" (' + (outcome.source || 'unknown source') + ') -- walking the picker by exact title.');
    const opener = openerByLabel('Category');
    if (!opener) {
      console.warn('[FAS Poshmark] Mapped category: Category control not found -- falling back to the search logic.');
      outcome.result = 'no-opener';
      persist();
      return false;
    }
    let committed = false;
    try {
      await vueOpenDropdown(opener);
      await sleep(400);
      // Same clean-root reset as pickCategory(): the dropdown can reopen already navigated into a department.
      const resetItems = await waitForMenuItems((el) => el.offsetParent !== null, 1000);
      const allCategoriesLink = resetItems.find((el) => norm(el.textContent) === 'all categories');
      if (allCategoriesLink) { realClick(allCategoriesLink); await sleep(350); }
      let failedAt = -1;
      for (let level = 0; level < parts.length; level++) {
        const row = await waitForPoshmarkExactRow(parts[level], 1500);
        if (!row) { failedAt = level; break; }
        realClick(row);
        await sleep(350);
      }
      if (failedAt !== -1) {
        console.warn('[FAS Poshmark] Mapped category: no single picker row is titled exactly "' + parts[failedAt] + '" at level ' + (failedAt + 1) + ' -- falling back to the search logic.');
        outcome.result = 'no-exact-row';
        outcome.failedLevel = parts[failedAt];
      } else {
        // Same commit check pickCategory() uses (Poshmark's own Vue state, read through the MAIN-world bridge).
        const catalogState = await bridgeCall('getCatalogCommitState', {});
        committed = !!(catalogState && catalogState.committed);
        console.log('[FAS Poshmark][catdbg] mapped category catalogState=', JSON.stringify(catalogState));
        if (!committed) outcome.result = 'not-committed';
      }
    } catch (e) {
      console.warn('[FAS Poshmark] Mapped category attempt threw -- falling back to the search logic:', e && e.message);
      outcome.result = 'error';
      committed = false;
    }
    // Always close the dropdown (success or not): an open panel leaks its rows into later fields' queries,
    // and the fallback logic reopens it itself.
    try {
      const closeRes = await bridgeCall('closeDropdown', { el: opener });
      if (!closeRes || !closeRes.closed) realClick(opener);
      await sleep(250);
    } catch (e) { /* closing is best-effort */ }
    if (!committed) {
      persist();
      return false;
    }
    // 1.0.91: compare the leaf with the control's VALUE (not its option panel), the Subcategory control and Poshmark's own
    // catalog state. When only department + category show and the path has a sub-category, pick it in the Subcategory
    // dropdown (exact title) and check again.
    let seen = await poshmarkLeafSources();
    let where = poshmarkLeafShownIn(leaf, seen.sources);
    if (!where && parts.length === 3 && await pickPoshmarkSubcategoryLeaf(leaf)) {
      seen = await poshmarkLeafSources();
      where = poshmarkLeafShownIn(leaf, seen.sources);
      if (where) where = 'subcategory-picked:' + where;
    }
    const shown = seen.shown;
    outcome.shown = shown.slice(0, 120);
    if (!where) {
      // Every level was an exact title match and Poshmark reports a committed category, so keep it -- but record
      // that the selected value does not show the leaf (UNVERIFIED live).
      console.warn('[FAS Poshmark] Category mapped and committed; the Category value shows "' + shown.slice(0, 80) + '" which does not contain "' + norm(leaf) + '" (keeping the selection).');
      outcome.result = 'selected-format-mismatch';
    } else {
      console.log('[FAS Poshmark] Category mapped and confirmed (' + where + '): value shows "' + shown.slice(0, 80) + '".');
      outcome.result = 'selected';
      outcome.confirmedBy = where;
    }
    persist();
    return true;
  }
  async function pickCategory(categoryText, breadcrumbText, genderHintText, mappedItem) {
    // 2026-10-05 (S-EXT-POSHMARK-CATEGORY-MAP): FindA.Sale's own mapped category goes first. Runs even when
    // categoryText is empty (the item may have no eBay category but still resolve from its title). On any miss
    // it returns false and everything below runs exactly as before.
    if (mappedItem && mappedItem.poshmarkCategoryPath) {
      try {
        if (await pickMappedPoshmarkCategory(mappedItem)) return { committed: true, confident: true };
      } catch (e) {
        console.warn('[FAS Poshmark] Mapped category error, using the search logic instead:', e && e.message);
      }
    }
    // BUG FIX 2026-08-22 (P0, Patrick-directed): used to return false immediately for an item with
    // no category at all, skipping the picker entirely -- but Size/Color/Condition are all locked
    // behind a committed category, so an item with no category ended up with none of those fields
    // fillable either. Falls through to the same picker + "Other" fallback below instead of bailing
    // early; an empty categoryText just means no scored candidate matches at any level, landing on
    // the "Other" fallback (pickOtherFallback above).
    const opener = openerByLabel('Category');
    if (!opener) {
      console.log('[FAS Poshmark][catdbg] opener NOT FOUND for "Category"');
      return { committed: false, confident: false };
    }
    const placeholderText = norm(opener.textContent);
    console.log('[FAS Poshmark][catdbg] opener found, text=', placeholderText.slice(0, 60));
    console.log('[FAS Poshmark][catdbg] opener.__vue__ typeof=', typeof opener.__vue__, 'hasIsExpaned=', !!(opener.__vue__ && 'isExpaned' in opener.__vue__));
    await vueOpenDropdown(opener);
    await sleep(400);
    // BUG FIX 2026-08-22 (S-EXT-POSHMARK-CATEGORY-STALE-STATE, P0, live-Chrome-confirmed root
    // cause of "nothing could be selected in the picker at all" on a real reinstall/retest --
    // NOT a scoring bug): live-confirmed on Patrick's real tab that re-opening this dropdown can
    // land it wherever it was last left navigated to (e.g. already inside "Men"'s subcategory
    // list) instead of the true top level -- Poshmark's own draft/dropdown state persisted across
    // a prior navigation attempt on the same page. When that happens, the department-scoring step
    // below scores against SUBcategory names (Accessories, Bags, ...) instead of the real 6
    // departments, guesses a department-shaped fallback that is actually a stale subcategory item,
    // clicking it can bounce the picker back to the top-level department list instead of
    // navigating deeper, and the leaf-matching loop then finds no real match and "Other" is never
    // reached -- exactly reproducing Patrick's report with zero categories selectable. Fix:
    // unconditionally click any visible "All Categories" entry first to force a clean reset to the
    // true root before doing any real scoring -- confirmed live present as a clickable item in
    // both the root view and every nested view, so this is always safe, not just a guess.
    const resetItems = await waitForMenuItems((el) => el.offsetParent !== null, 1000);
    console.log('[FAS Poshmark][catdbg] resetItems (' + resetItems.length + '):', resetItems.map((el) => norm(el.textContent)));
    const allCategoriesLink = resetItems.find((el) => norm(el.textContent) === 'all categories');
    console.log('[FAS Poshmark][catdbg] allCategoriesLink found=', !!allCategoriesLink);
    if (allCategoriesLink) { realClick(allCategoriesLink); await sleep(350); }
    const breadcrumbSegments = (breadcrumbText || '').split(':').map((s) => s.trim()).filter(Boolean);
    let pickedAny = false;
    // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed root cause of "Poshmark still
    // wants category selected first"): the old genderHint step required an EXACT breadcrumb
    // segment equal to "men"/"women"/"kids"/"men's"/"women's" -- confirmed against
    // extensionController.ts (S-EXT-BATCH-12 comment) that `categoryBreadcrumb` is `it.category`,
    // documented in schema.prisma as "eBay L1 category name" but in practice whatever the AI
    // tagging pipeline wrote -- NOT guaranteed to contain a clean standalone "men"/"women" segment
    // for every item (schema says L1 name like "Home & Garden" with no gender segment at all is
    // also a real, valid shape). When no exact segment matched, this whole department-selection
    // step was skipped entirely with ZERO fallback -- live-confirmed Poshmark's own "All
    // Categories" option is a dead end (doesn't reveal subcategories, doesn't commit anything), so
    // Category was NEVER set, and Poshmark's own real validation then correctly blocked
    // Size/Condition/Price with "select category first" -- exactly Patrick's report. Replaced the
    // exact-token requirement with the SAME scored-matching bestScoringOption/scoreMatch mechanism
    // already used for every deeper level below: scores every breadcrumb segment AND categoryText
    // itself against Poshmark's real 7 department options (All Categories/Women/Men/Kids/Home/
    // Pets/Electronics, confirmed live), picks whichever candidate scores best across all of them.
    // This still correctly resolves "men"/"women" when present (scores highest via an exact/
    // whole-word match) but no longer hard-fails when the breadcrumb doesn't have a clean gender
    // token -- e.g. a raw L1 name like "Home & Garden" now scores against "Home" via shared-word
    // matching instead of being silently skipped.
    const items0 = await waitForMenuItems((el) => el.offsetParent !== null && norm(el.textContent) !== 'all categories', 1500);
    console.log('[FAS Poshmark][catdbg] items0 (' + items0.length + '):', items0.map((el) => norm(el.textContent)));
    // FEATURE 2026-08-22 (S-EXT-POSHMARK-GENDER-HINT, Patrick-directed, live-Chrome-confirmed the
    // problem this addresses): a real "men's"/"women's" word found in the item's own title/
    // description is a much stronger signal than categoryText's generic fuzzy match, and unlike
    // the items0[0] default below, actually earns "confident" treatment (see deptWasGuessed below)
    // since it's a genuine match, not an arbitrary first-in-list guess. Placed FIRST so it wins
    // ties, but still goes through the normal scoring loop below rather than short-circuiting it.
    const genderHint = detectPoshmarkGenderHint(genderHintText || '');
    // BUG FIX 2026-09-04 (S-EXT-POSHMARK-COMICS-MAGAZINES, Patrick-directed, live-Chrome-confirmed
    // -- corrects a same-session wrong first pass that assumed no real category existed at all).
    // Live-verified against Poshmark's OWN real listings (not the empty create-listing picker):
    // opened real, established sellers' actual comic-book and magazine listings
    // (poshmark.com/listing/Vintage-DC-Comics-1988-Flash-Gordon-1-Comic-Book-..., a 1400+-sale
    // seller; poshmark.com/listing/Vintage-1991-Simpsons-Illustrated-Magazine-Premiere-Issue-...,
    // a 300+-sale seller) and both are filed under Home > Accents > Coffee Table Books -- the
    // real, actively-used category real Poshmark sellers pick for comic books and magazines, not
    // a narrow "large photography books" niche as assumed from the blog post alone. Comic/
    // magazine/collectible-print breadcrumb segments (e.g. "Collectibles:Comic Books &
    // Memorabilia:Comics:Comics & Graphic Novels", "Books & Magazines:Magazines") share no word
    // with "Home", so the normal department-scoring loop below would never resolve to Home on its
    // own -- this hint supplies "Home" as a real, evidence-based department candidate (same
    // mechanism as genderHint above), not a guess, so deptWasGuessed correctly stays false.
    const mediaHint = /\b(comic|comics|graphic novel|manga|magazine|periodical)\b/i.test(categoryText) ? 'Home' : null;
    const departmentCandidates = [genderHint, mediaHint, ...breadcrumbSegments, categoryText].filter(Boolean);
    console.log('[FAS Poshmark][catdbg] genderHint=', genderHint, 'departmentCandidates=', departmentCandidates);
    let bestDept = null, bestDeptScore = -1;
    for (const cand of departmentCandidates) {
      const scored = bestScoringOption(items0, cand);
      if (!scored) continue;
      const score = scoreMatch(norm(scored.textContent), norm(cand));
      if (score !== null && score > bestDeptScore) { bestDeptScore = score; bestDept = scored; }
    }
    // BUG FIX 2026-08-22 (P0, Patrick-directed, live-Chrome-confirmed): when NO department
    // candidate scored a match at all (live-confirmed real case: item.categoryBreadcrumb was empty
    // for this item and "Tracksuits & Sets" shares no word with any of Poshmark's real 6 departments
    // -- Women/Men/Kids/Home/Pets/Electronics, confirmed live), this used to leave the picker sitting
    // at the unclicked top level with NOTHING selected -- "Poshmark's top-level menu could not be
    // steered at all", exactly Patrick's report. Defaults to a real department instead of giving up
    // -- some department, even a guessed one, is required before ANY subcategory (including
    // "Other") can even be reached.
    // BUG FIX 2026-08-22 (S-EXT-POSHMARK-RUN-SUMMARY, Patrick-directed): was defaulting to
    // items0[0] (live-confirmed to be Poshmark's own list order, which put "Women" first) --
    // arbitrary, and biased every zero-signal item toward Women's sizing regardless of what it
    // actually was. Patrick: "should it not default to mens sizing? otherwise 90% of tee-shirts
    // other things that are gender neutral will just be stuck in limbo" -- defaults to "Men"
    // specifically when it's present in the real options, falling back to items0[0] only if a
    // "Men" entry genuinely isn't found (shouldn't happen on Poshmark's real 6-department list,
    // but never crash if it did). This is still a guess (deptWasGuessed stays true either way) --
    // see run()'s use of this flag for the run-summary note, not a publish-blocking gate anymore.
    const deptWasGuessed = !bestDept;
    if (!bestDept && items0.length) {
      const menOption = items0.find((el) => norm(el.textContent) === 'men');
      bestDept = menOption || items0[0];
    }
    console.log('[FAS Poshmark][catdbg] bestDept=', bestDept ? norm(bestDept.textContent) : null, 'deptWasGuessed=', deptWasGuessed);
    if (bestDept) { realClick(bestDept); pickedAny = true; await sleep(350); }
    const levelQueries = categoryText.split(':').map((s) => s.trim()).filter(Boolean);
    let remaining = (levelQueries.length > 1 ? levelQueries.slice(1) : levelQueries).map((seg, i) => ({ seg, i }));
    // BUG FIX 2026-08-31 (Patrick live report -- "Lamps" landed on "Home > Other" -- root-caused
    // live, not guessed: walked Poshmark's real picker directly. Home's real 14 subcats (Accents/
    // Art/Bath/Bedding/Design/Dining/Games/Holiday/Kitchen/Office/Party Supplies/Storage &
    // Organization/Wall Decor/Other) and Accents' real 12 leaves (Accent Pillows/Baskets & Bins/
    // Candles & Holders/Coffee Table Books/Curtains & Drapes/Decor/Door Mats/Faux Florals/
    // Furniture Covers/Lanterns/Picture Frames/Vases/None) confirmed live to have NO lighting/lamp
    // category anywhere -- "lamp" shares no word or >=3-char substring with any real leaf,
    // including "Lanterns", so the normal scoring loop correctly found nothing and "Other" was
    // the honest result, not a matching bug. Home > Accents > Decor is Poshmark's own general
    // catch-all leaf one level in from Other -- a real, specific, browsable bucket. Added as an
    // EXTRA scoring candidate only for this confirmed gap (lamp/lighting/fixture keywords under
    // Home) -- a real matching segment elsewhere still wins purely on score, this only helps when
    // nothing else would have matched anyway. Still lands with confident=false (goes through the
    // normal usedOtherFallback-style scoring, not a forced pick), so it's still surfaced to the
    // organizer for review, just with a more specific starting point than the bare department.
    if (bestDept && /home/.test(norm(bestDept.textContent)) && /\b(lamp|lamps|lighting|light fixture|chandelier|sconce)\b/i.test(categoryText)) {
      remaining.push({ seg: 'Accents', i: remaining.length });
      remaining.push({ seg: 'Decor', i: remaining.length });
    }
    // BUG FIX 2026-08-31 (Patrick live report: a Martha Stewart Christmas tree also fell back to
    // "Home > Other" -- confirmed live this same session that "Holiday" is one of Home's real 14
    // subcategories, via a direct walk of Poshmark's own picker, same reconnaissance method as the
    // lamp fix above). Unlike the lamp case, Holiday's own leaf names were NOT verified live this
    // session -- only add "Holiday" itself as a candidate (one level, not a guessed leaf under it)
    // so this never invents a subcategory name that hasn't actually been confirmed to exist. Still
    // lands with confident=false, still surfaced for review.
    if (bestDept && /home/.test(norm(bestDept.textContent)) && /\b(christmas|xmas|holiday|ornament|wreath)\b/i.test(categoryText)) {
      remaining.push({ seg: 'Holiday', i: remaining.length });
    }
    // BUG FIX 2026-09-04 (S-EXT-POSHMARK-COMICS-MAGAZINES, continued -- see mediaHint comment
    // above for the live-verification evidence). Same extra-scoring-candidate mechanism as the
    // lamp/Holiday fixes above, but for comics/magazines: pushes Home > Accents > Coffee Table
    // Books as a real, confirmed-correct destination leaf.
    if (bestDept && /home/.test(norm(bestDept.textContent)) && /\b(comic|comics|graphic novel|manga|magazine|periodical)\b/i.test(categoryText)) {
      remaining.push({ seg: 'Accents', i: remaining.length });
      remaining.push({ seg: 'Coffee Table Books', i: remaining.length });
    }
    // BUG FIX 2026-08-22 (P0, Patrick-directed, live-Chrome-confirmed): tracks whether a REAL
    // subcategory-level match was ever clicked in this loop, separate from `pickedAny` (which is
    // also true just from the department click above). Needed below to decide whether to fall back
    // to Poshmark's own "Other" option.
    let anyLeafPicked = false;
    for (let level = 0; level < 3; level++) {
      const items = await waitForMenuItems((el) => el.offsetParent !== null, 1500);
      console.log('[FAS Poshmark][catdbg] leaf level', level, 'items (' + items.length + '):', items.map((el) => norm(el.textContent)));
      if (!items.length) break;
      let best = null, bestScoreForLevel = -1, bestRemainingIdx = -1;
      for (let r = 0; r < remaining.length; r++) {
        const candidate = bestScoringOption(items, remaining[r].seg);
        if (!candidate) continue;
        const score = scoreMatch(norm(candidate.textContent), norm(remaining[r].seg));
        if (score !== null && score > bestScoreForLevel) { bestScoreForLevel = score; best = candidate; bestRemainingIdx = r; }
      }
      console.log('[FAS Poshmark][catdbg] leaf level', level, 'best=', best ? norm(best.textContent) : null, 'score=', bestScoreForLevel);
      if (!best) break; // no remaining segment is a real match for this level -- stop rather than guess
      realClick(best);
      pickedAny = true;
      anyLeafPicked = true;
      if (bestRemainingIdx !== -1) remaining.splice(bestRemainingIdx, 1);
      await sleep(350);
    }
    // BUG FIX 2026-08-22 (P0, Patrick-directed, live-Chrome-confirmed): live-confirmed that clicking
    // JUST a department (e.g. "Kids"), with NO subcategory chosen at all, already sets
    // `catalogVm.selectedDepartment` to a real (truthy) object -- so the OLD committed check below
    // would already read true right after the department-default above, before ever trying "Other",
    // leaving Category stuck on a bare, unspecific department. A department alone is a much weaker
    // result than a real subcategory (live-confirmed present in both Men's and Women's lists as the
    // LAST item, e.g. "Men > Other", "Women > Other") -- whenever no real subcategory was matched
    // above, try Poshmark's own "Other" now, while the subcategory panel is still open, BEFORE
    // checking commit state or closing the dropdown at all.
    console.log('[FAS Poshmark][catdbg] anyLeafPicked=', anyLeafPicked);
    let usedOtherFallback = false;
    if (!anyLeafPicked) {
      const otherPicked = await pickOtherFallback(3);
      console.log('[FAS Poshmark][catdbg] pickOtherFallback result=', otherPicked);
      if (otherPicked) { anyLeafPicked = true; usedOtherFallback = true; }
    }
    // Poshmark's real Vue state is the only reliable signal: `ListingEditorCatalog`'s
    // `selectedDepartment` / `selectedGroup` / `lastSelectedCategoryData` are null until a category
    // is genuinely committed (live-confirmed: all three are null before any click, and
    // `selectedDepartment` becomes a real object immediately after even a department-only click).
    // Read AFTER the Other-fallback attempt above, since Other itself changes this state too.
    // BUG FIX 2026-08-22 (S-EXT-POSHMARK-ISOLATED-WORLD, P0) -- see vueOpenDropdown's comment
    // for the full root cause. This qa('*') + el.__vue__ walk can never find a real Vue instance
    // from this isolated-world script; routed through the MAIN-world bridge instead.
    const catalogState = await bridgeCall('getCatalogCommitState', {});
    console.log('[FAS Poshmark][catdbg] pickCategory catalogState=', JSON.stringify(catalogState));
    const committed = !!(catalogState && catalogState.committed);
    // Always close the dropdown before returning, success or failure -- live-confirmed an
    // unclosed Category panel leaks its still-visible department/leaf <li> items into every
    // later field's global li/role query (this is exactly how Size's optionElByText('M') matched
    // a stray "Women" <li> left over from this panel instead of any real size option).
    const closeRes = await bridgeCall('closeDropdown', { el: opener });
    if (!closeRes || !closeRes.closed) realClick(opener);
    await sleep(250);
    if (!committed) {
      console.warn('[FAS Poshmark] Category "' + categoryText + '" -- nothing could be selected in the picker at all (UNVERIFIED taxonomy) -- left for the organizer to choose.');
      return { committed: false, confident: false };
    }
    // FEATURE 2026-08-22 (S-EXT-AUTOPUBLISH-POLICY, Patrick-directed live-Chrome-confirmed): a
    // guessed department or an "Other" fallback is NOT a confident match -- live-confirmed real
    // case (a men's Adidas tracksuit with no gender signal in its category/breadcrumb) landed on
    // "Women > Other" purely because that happened to be items0[0], Poshmark's first department in
    // the list. That is an acceptable stopgap for a HUMAN to review and correct before publishing
    // (which is exactly what happens when autoPublish is off), but auto-publish must never commit a
    // guessed department to a live Poshmark listing unreviewed -- see run()'s use of this flag.
    const confident = !(deptWasGuessed || usedOtherFallback);
    if (!confident) {
      console.warn('[FAS Poshmark] Category "' + categoryText + '" had no confident match against Poshmark\'s real taxonomy' + (usedOtherFallback ? ' -- fell back to "Other"' : ' -- department was guessed') + '. Review and correct the category before publishing.');
    }
    return { committed: true, confident: confident };
  }

  // BUG FIX 2026-08-22 (P0, Patrick-directed, live-Chrome-confirmed): the prior 5-tier
  // NWT/NWOT/EUC/VGUC/GUC set below was NOT Poshmark's real condition taxonomy at all -- it's the
  // wording used elsewhere (Mercari/eBay-style) but live-confirmed Poshmark's own Condition picker
  // has exactly 4 real options: "New With Tags (NWT)", "Like New", "Good", "Fair" (each with its
  // own description line, e.g. "Good" / "Gently used with minimal signs of wear, to note in
  // description or photos"). Since none of the old fabricated labels ("GUC (Good Used
  // Condition)", etc.) exist anywhere in Poshmark's real DOM, optionElByText could never find a
  // match and Condition silently failed on every single item, regardless of the
  // optionPrimaryText length-cap fix above. Corrected to the real 4 values.
  const CONDITION_LABELS = {
    NWT: 'New With Tags (NWT)',
    LIKE_NEW: 'Like New',
    GOOD: 'Good',
    FAIR: 'Fair'
  };
  // Maps FindA.Sale's condition value to Poshmark's real 4-tier wording (live-confirmed 2026-08-22,
  // not third-party-blog sourced).
  // BUG FIX 2026-08-22 (P0, Patrick-directed, live-DB-confirmed): the fuzzy regex chain below was
  // built assuming free-text condition strings ("brand new", "very good", "excellent") -- but the
  // real value reaching this function is NEVER free text. extensionController.ts's shared item
  // payload (used by every crosslister platform, not just Facebook) runs `it.condition` through
  // `toFacebookCondition()` before it ever leaves the backend, which only ever emits exactly 4
  // strings: 'New', 'Used - Like New', 'Used - Fair', 'Used - Good' (default). Confirmed live via a
  // direct production DB query: this exact failing item had condition='NEW' in the Item table, which
  // toFacebookCondition() turns into plain 'New' -- and plain "New" matches NONE of the old regexes
  // (no "with tag", no "brand", no trailing comma), so it fell through to the GOOD default. That is
  // the exact, confirmed root cause of "chose Good for a brand new sealed item" (Patrick,
  // 2026-08-22). Switches on the exact known strings first (mirrors toFacebookCondition's own
  // switch-based approach for reliability), falling back to the old fuzzy matching only for any
  // value that doesn't look like this file's real, finite input space -- defensive in case that
  // shared payload function ever changes upstream.
  function mapPoshmarkCondition(condition) {
    const c = norm(condition);
    if (!c) return CONDITION_LABELS.GOOD;
    if (c === 'new') return CONDITION_LABELS.NWT;
    if (c === 'used - like new') return CONDITION_LABELS.LIKE_NEW;
    if (c === 'used - fair') return CONDITION_LABELS.FAIR;
    if (c === 'used - good') return CONDITION_LABELS.GOOD;
    if (/(new with tag|nwt|brand new|new,)/.test(c)) return CONDITION_LABELS.NWT;
    if (/(new without tag|nwot|like new|excellent)/.test(c)) return CONDITION_LABELS.LIKE_NEW;
    if (/(very good|good)/.test(c)) return CONDITION_LABELS.GOOD;
    if (/fair/.test(c)) return CONDITION_LABELS.FAIR;
    return CONDITION_LABELS.GOOD; // ambiguous default
  }

  function photoInput() {
    return document.querySelector('input[type="file"][accept*="image"]') || document.querySelector('input[type="file"]');
  }
  // Reuses the SAME cross-origin photo-fetch pattern as fas-craigslist.js/fas-content.js --
  // background.js's 'fetchPhotos' message does the actual cross-origin fetch (host_permissions
  // already cover Cloudinary/eBay image hosts), this just builds the DataTransfer and assigns
  // it to whatever file input the dropzone exposes. First photo in the array = cover shot,
  // matching the order the array already comes in (never reordered here).
  async function injectPhotos(urls) {
    if (!urls || !urls.length) { tWarn('no_photos', 'This item has no photos to upload', {}); return false; }
    let resp;
    try { resp = await chrome.runtime.sendMessage({ type: 'fetchPhotos', urls: urls.slice(0, 16) }); } catch (e) { tError('photo_fetch_failed', 'Could not download the item photos', { error: String((e && e.message) || e).slice(0, 120) }); return false; }
    if (!resp || !resp.ok || !resp.dataUrls || !resp.dataUrls.length) { tWarn('photo_fetch_empty', 'The photo download returned nothing usable', { ok: !!(resp && resp.ok), count: resp && resp.dataUrls ? resp.dataUrls.length : 0, requested: Math.min(urls.length, 16) }); return false; }
    const input = photoInput();
    if (!input) { tWarn('photo_input_missing', 'Could not find Poshmark\'s photo upload box', { downloaded: resp.dataUrls.length }); return false; }
    tInfo('photos_attaching', 'Attaching ' + resp.dataUrls.length + ' photo(s) to the listing', { requested: Math.min(urls.length, 16), downloaded: resp.dataUrls.length });
    const dt = new DataTransfer();
    resp.dataUrls.forEach((durl, i) => {
      const parts = durl.split(',');
      const meta = parts[0], b64 = parts[1];
      const type = (meta.match(/data:(.*?);/) || [])[1] || 'image/jpeg';
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
      dt.items.add(new File([bytes], 'photo-' + (i + 1) + '.jpg', { type }));
    });
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await dismissCovershotModal();
    return true;
  }

  // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed): live-confirmed Poshmark opens its
  // own native "Select a Covershot" confirmation dialog (a real page-covering modal, "Apply"/
  // "Cancel" buttons) automatically after photos are added to the dropzone -- this file never
  // dismissed it. Since fillListing() calls injectPhotos() LAST, this didn't block that same run's
  // own Category/Brand/Size fills, but it stayed open afterward and blocked every subsequent
  // interaction (Patrick's own manual review, or the next queued item's run) -- confirmed live:
  // "Poshmark still on the select a covershot" matches exactly. Accepts Poshmark's own default
  // cover selection (first photo, already highlighted) by clicking Apply -- never picks a
  // different photo, just clears the blocking dialog so the rest of the flow can proceed.
  async function dismissCovershotModal() {
    // BUG FIX 2026-09-03 (S-EXT-POSHMARK-COVERSHOT-TIMING, Patrick live-Chrome-confirmed: a 9-photo
    // item -- "Brigade #1 Blood Brothers Part 1" -- got stuck on Poshmark's own "Select a
    // Covershot" dialog, tab shared directly). Root cause: this only waited a single fixed 400ms
    // then checked ONCE for the Apply button, with no retry -- fine for a couple of photos, but
    // Poshmark's own image processing for a full batch (9 photos here) can easily take longer than
    // that before the modal even mounts, so the one-shot check ran before the button existed and
    // never got a second chance. Switched to the same waitForSelector poll every other wait in this
    // file already uses, up to 5s -- long enough for a full 16-photo batch, still fast when the
    // modal (or nothing) appears quickly.
    const applyBtn = await waitForSelector(
      () => qa('button').find((b) => norm(b.textContent) === 'apply' && b.offsetParent !== null),
      5000
    );
    if (applyBtn) { realClick(applyBtn); await sleep(300); return true; }
    return false;
  }

  // Detects whether this page actually looks like Poshmark's listing form (Title + Price fields
  // present) rather than trusting POST_URL_HINT's path to be exactly right -- the real URL was
  // never live-confirmed this session. Stays silent (does nothing) if it can't confirm, same
  // "never guess a whole page" posture as fas-gumtree-au.js.
  function looksLikeSellForm() {
    return !!(fieldByLabel('Title') && (fieldByLabel('Price') || fieldByLabel('Listing Price')));
  }

  // BUG FIX 2026-08-19 (S-EXT-BATCH-5, P0, live-Chrome-confirmed): run()'s gate used to check
  // looksLikeSellForm() exactly ONCE, immediately, with no retry -- live-confirmed on Mercari this fires too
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
      if (looksLikeSellForm()) return 'ready';
      await sleep(400);
    }
    return 'timeout';
  }


  // Best-effort: flags the "recent app login" caveat from Poshmark's own help docs if the form
  // doesn't look filled-out-able at all (no Title field found even though we're on a poshmark.com
  // page that isn't an obvious interstitial) -- informational only, never blocks anything else.
  function maybeShowAppLoginHint() {
    if (!fieldByLabel('Title') && !looksLikeInterstitial()) {
      overlayWarn('This page doesn\'t look like a fillable Poshmark listing form. Poshmark\'s own help docs mention some web listing features may need a recent sign-in through the Poshmark app -- try that if this form stays empty, then reopen the extension.' + button('fas-posh-close', 'Close', false));
      closeBtnHandler();
      return true;
    }
    return false;
  }

  // BUG FIX 2026-08-31 (Patrick live report: run stuck on Poshmark's own "Missing Price" dialog
  // on item 12/12, tab shared directly -- root-caused live, not guessed): fillListing() already
  // computes fillResult.fieldNotes, including a specific "Price could not be set..." note whenever
  // fillPoshmarkPrice() genuinely fails (see fillListing's own Price block) -- but this function
  // never received or rendered fieldNotes at all, in EITHER of its two call sites (the plain
  // manual-review path, and doPoshmarkAutoPublish's own fallback when the final publish button
  // can't be reached). The generic "category/brand/size/color are UNVERIFIED guesses" line doesn't
  // even mention Price, so a genuine Price-fill failure was completely invisible until Poshmark's
  // own required-field validation blocked the organizer with no context. Now takes fieldNotes and
  // renders them the same way doPoshmarkAutoPublish's own end-of-run notes rollup already does.
  function showReviewOverlay(item, index, total, photosOk, fieldNotes) {
    const more = (index + 1) < total;
    const notes = fieldNotes || [];
    const notesHtml = notes.length
      ? '<div style="margin-top:6px;font-size:12px;color:#ffcf7a"><ul style="margin:4px 0 0 16px;padding:0">' +
        notes.map((n) => '<li>' + escapeHtml(n) + '</li>').join('') + '</ul></div>'
      : '';
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Filled <b>' + escapeHtml(item.title) + '</b> as best we could.</div>' +
      '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Review every field (category/brand/size/color are UNVERIFIED guesses), then click Poshmark\'s own <b>List this item</b> yourself.</div>' +
      notesHtml +
      (!photosOk ? '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Photos may not have attached -- add them on this screen.</div>' : '') +
      button('fas-posh-next', more ? 'I posted — next item &#9654;' : 'I posted — done', true) +
      button('fas-posh-review-skip', more ? 'Skip this item (not posted) &#9654;' : 'Skip this item (not posted)', false) +
      button('fas-posh-close', 'Close', false) +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
    const next = document.getElementById('fas-posh-next');
    if (next) next.onclick = async () => {
      await fasPoshMarkListed(item.id, await fasPoshCaptureFromCloset(item, await fasListingRef('POSHMARK', 0)));
      await fasPoshAdvance(item.id);
      if (more) { await navigateToPoshmarkCreateListing(); } else { clearPoshNavRetryState(); clearPoshPublishAttemptState(); bar && bar.remove(); }
    };
    // 1.0.66: advance WITHOUT marking listed (the only other way forward was "I posted", which would mark it listed).
    const skip = document.getElementById('fas-posh-review-skip');
    if (skip) skip.onclick = async () => {
      skip.disabled = true;
      tInfo('item_skipped', 'You skipped this item. It was NOT marked listed on Poshmark.', { reason: 'review_skipped' });
      await fasPoshAdvance(item.id, 'review_skipped');
      if (more) { await navigateToPoshmarkCreateListing(); } else { clearPoshNavRetryState(); clearPoshPublishAttemptState(); bar && bar.remove(); }
    };
    closeBtnHandler();
  }

  // FEATURE 2026-08-22 (S-EXT-AUTOPUBLISH-POLICY): auto-publish support -- see file header.
  // Finds a visible button by its exact visible text, never a class name.
  function findPoshmarkVisibleButtonByText(text) {
    return qa('button').find((b) => b.offsetParent !== null && norm(b.textContent) === text);
  }
  // BUG FIX 2026-08-22 (S-EXT-POSHMARK-PUBLISH-BUTTON-TEXT, P0, live-Chrome-confirmed via a direct
  // DOM query on Patrick's real tab after Next successfully advanced to the review step): the real
  // button reads "List this item", not "List This Listing" -- this file's own popup-facing copy
  // (fas-poshmark.js's showReviewOverlay / popup.html) used the wrong wording throughout, so this
  // exact-text check never matched even once Next correctly got clicked, and every run silently
  // fell back to manual review. Checks both the confirmed real text and the originally-assumed one
  // defensively, in case Poshmark ever A/B tests the copy.
  function findPoshmarkPublishButton() {
    return findPoshmarkVisibleButtonByText('list this item') || findPoshmarkVisibleButtonByText('list this listing');
  }
  // BUG FIX 2026-08-22 (S-EXT-POSHMARK-NEXT-STEP, P0, live-Chrome-confirmed on Patrick's real tab):
  // findPoshmarkPublishButton() alone never found anything on a real run -- Poshmark's actual
  // create-listing flow is TWO steps: a "Next" button (live-confirmed `data-test="next"`, sitting
  // in a `.form__actions` container -- the main form's own primary action bar, not some unrelated
  // modal) advances from the fill form to a review/confirm screen, and only THERE does the real
  // "List This Listing" button appear. The old code looked for the final button immediately, never
  // found it, and silently fell back to manual review every time -- exactly matching Patrick's live
  // report ("didn't click the next button or list the item button"). Live-confirmed distinct from
  // the unrelated "Single Item"/"Multi Item" buttons also visible on this page (different
  // data-test values, different container) -- those are never touched.
  function findPoshmarkNextButton() {
    return qa('button').find((b) => b.offsetParent !== null && (b.getAttribute('data-test') === 'next' || norm(b.textContent) === 'next'));
  }
  async function waitForPoshmarkFinalPublishButton(maxWaitMs) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      const btn = findPoshmarkPublishButton();
      if (btn) return btn;
      await sleep(300);
    }
    return null;
  }

  // BUG FIX 2026-08-31 (S-EXT-POSHMARK-FRAGILE-MODAL, P1, live-Chrome-confirmed on Patrick's real
  // tab, tab shared directly): Poshmark shows an additional native confirmation modal ("Fragile
  // Item Detected") for items in categories it flags as breakable (this run: category "Home /
  // Other") -- this is Poshmark's own shipping disclaimer copy ("package carefully... if damaged
  // in transit... we will be unable to compensate you"), NOT a security/verification screen.
  // looksLikeInterstitial() correctly does not match this text, and it must never be treated as
  // one -- a real human seller sees and clicks through this exact modal routinely; it is the
  // expected next step of the SAME publish action already initiated, not a new consequential
  // decision. Before this fix: clicking "List this item" opened this modal ON TOP of the
  // still-present sell form. waitForPoshmarkPublishConfirmation() below only polled
  // looksLikeSellForm() -- the form itself never goes away, it's just covered by the modal -- so
  // the poll always timed out after 6s and fell into doPoshmarkAutoPublish's "couldn't confirm"
  // UNVERIFIED warning branch. Confirmed live 2026-08-31: exact repro of Patrick's report (the
  // extension's own honest UNVERIFIED overlay firing instead of a real publish).
  // BUG FIX 2026-08-31 (S-EXT-POSHMARK-FRAGILE-MODAL-CHAINED, live-Chrome-confirmed, tab shared
  // directly, same session as the fix above): clicking the outer "Fragile Item Detected" modal's
  // own "Publish Listing" button does NOT publish -- Poshmark chains a SECOND confirmation modal
  // (same disclaimer restated: "By publishing this listing I understand that if items are not
  // packaged securely and break in transit, Poshmark will not be compensating me."), with its own
  // short-text "Publish" button and a "Cancel" button. Detected via this restated disclaimer's
  // distinctive tail phrase rather than a second "fragile item detected" check, since the outer
  // modal's heading is gone by the time this one is showing. Written as a loop rather than two
  // fixed steps because there is no live-confirmed guarantee Poshmark stops at exactly two layers
  // -- each iteration just asks "is SOME known fragile-flow confirmation still open" and clicks
  // whichever one currently matches; it naturally stops matching (and this returns null) once
  // every layer Poshmark actually showed has been dismissed.
  function findPoshmarkFragileModalPublishButton() {
    const lower = bodyText().toLowerCase();
    // BUG FIX 2026-08-31 (P0, live-Chrome-confirmed root cause on Patrick's real shared tab --
    // NOT a timing issue, the earlier 6000->15000 widen changed nothing because this is a logic
    // bug that repeats identically on every single poll no matter how long you wait): Poshmark
    // does NOT remove the outer "Fragile Item Detected" modal's DOM/text when its own "Publish
    // Listing" button is clicked -- it stays present underneath the new inner confirmation dialog
    // that opens on top, and findPoshmarkVisibleButtonByText only checks b.offsetParent !== null
    // (layout presence), which says nothing about z-order/occlusion -- so that outer button reads
    // as just as "visible" as before. With the outer check FIRST and an early return, this used to
    // re-match "fragile item detected" and re-return the SAME already-clicked, now-dead outer
    // button on every single poll, and never once reached the inner "will not be compensating me"
    // branch -- confirmed live: both modals visibly stacked, toast already fired, exactly this
    // trace. Checking the INNER (more specific, only-present-after-the-outer-was-already-
    // dismissed-once) condition FIRST fixes this: once the inner confirm dialog is actually open,
    // its own text is what's checked, its own "Publish" button is what's returned -- the outer
    // check only ever fires again if the inner dialog is genuinely not open.
    if (lower.indexOf('will not be compensating me') !== -1) {
      const innerBtn = findPoshmarkVisibleButtonByText('publish');
      if (innerBtn) return innerBtn;
    }
    if (lower.indexOf('fragile item detected') !== -1) {
      const outerBtn = findPoshmarkVisibleButtonByText('publish listing');
      if (outerBtn) return outerBtn;
    }
    return null;
  }
  // 1.0.90: each fragile-chain button is clicked at most once per publish attempt, at most POSH_FRAGILE_MAX_CLICKS in total, and
  // nothing is clicked after the inner "Publish" (the outer modal stays in the DOM under it and used to be re-clicked in a loop).
  const POSH_FRAGILE_MAX_CLICKS = 2;
  async function dismissPoshmarkFragileModalIfPresent(chain) {
    const st = chain || { clicked: new Set(), count: 0, innerDone: false };
    if (st.innerDone || st.count >= POSH_FRAGILE_MAX_CLICKS) return false;
    const btn = findPoshmarkFragileModalPublishButton();
    if (!btn || st.clicked.has(btn)) return false;
    const isInner = bodyText().toLowerCase().indexOf('will not be compensating me') !== -1;
    st.clicked.add(btn);
    st.count++;
    if (isInner) st.innerDone = true;
    overlay('<b>FindA.Sale</b> - Poshmark flagged this as a fragile item; continuing publish...');
    await humanPause(300, 600);
    realClick(btn);
    return true;
  }

  // Confirms a real publish happened by polling for the sell form to disappear (Title field gone)
  // -- no live-confirmed success marker exists yet (CODE-ONLY/UNTESTED, file header), so this is
  // the same conservative "did the form go away" signal fas-craigslist.js uses for its own publish
  // confirmation (waitForCraigslistPublish), adapted to this file's own looksLikeSellForm() check.
  // Also polls for and clicks through every layer of the Fragile Item modal chain above -- see
  // findPoshmarkFragileModalPublishButton's own comment for the full incident this closes. Checked
  // on EVERY iteration (not just once) so a second (or further) chained confirmation is still
  // caught after the first is dismissed.
  async function waitForPoshmarkPublishConfirmation(maxWaitMs) {
    const start = Date.now();
    const fragileChain = { clicked: new Set(), count: 0, innerDone: false };
    while (Date.now() - start < maxWaitMs) {
      const dismissed = await dismissPoshmarkFragileModalIfPresent(fragileChain);
      if (dismissed) { await sleep(400); continue; }
      if (!looksLikeSellForm()) return true;
      await sleep(400);
    }
    return false;
  }

  // FEATURE 2026-08-22 (S-EXT-POSHMARK-RUN-SUMMARY, Patrick-directed): "if you have those kinds
  // of issues they should be given a default to get them published, reported at the end of the
  // run and should not be a reason to stop the extension continuing forward" -- a guessed category
  // no longer blocks auto-publish (see run()'s call site below). Instead this records a note via
  // background.js's fasPoshmarkRunNotes list, and the LAST item in the run reads all of them back
  // and shows a roll-up instead of silently publishing N-1 guessed items with zero visibility.
  // ---- Poshmark label cost (1.0.71, 2026-10-27, Patrick). Poshmark's prepaid label covers up to 5 lb; heavier labels are
  // deducted from the seller's earnings: $5 (5-10 lb), $10 (10-15 lb), $15 (15-25 lb), the full shipping cost over 25 lb
  // (Poshmark blog 2026-02-13; seller pays since 2026-10-26). The server computes it per item (item.poshmarkLabel, from
  // packages/backend/src/services/poshmarkLabelSurcharge.ts) and that is what is shown. poshLabelSurchargeUsd is a reference
  // copy of the tiers (tests only since 1.0.72; an older server gets no note). KEEP IN SYNC with poshmarkOverweightSurchargeUsd there (same tiers and edges).
  function poshLabelSurchargeUsd(weightOz) {
    const w = Number(weightOz);
    if (weightOz == null || !isFinite(w) || w <= 0) return { surchargeUsd: null, fullLabelCost: false };
    if (w <= 80) return { surchargeUsd: 0, fullLabelCost: false };
    if (w <= 160) return { surchargeUsd: 5, fullLabelCost: false };
    if (w <= 240) return { surchargeUsd: 10, fullLabelCost: false };
    if (w <= 400) return { surchargeUsd: 15, fullLabelCost: false };
    return { surchargeUsd: null, fullLabelCost: true }; // full USPS cost; the amount comes from the server's estimate
  }
  // { surchargeUsd, fullLabelCost, weightLb, source } for an item: the server's poshmarkLabel, else nothing. Pure.
  // 1.0.72 (2026-10-27, live on 1.0.71): no local fallback. In the queue payload item.packageWeightOz is the server's RESOLVED
  // effective weight (computeEffectivePackageWeight), which can be a category or keyword estimate, so reading it here labelled a
  // guitar strap with no saved weight (photo estimate 4 oz) "6.0 lb (from your saved package weight)". Without the server's
  // poshmarkLabel (an older backend) no label note is shown at all, and only the server's source 'organizer' ever reads as saved.
  function poshLabelInfoFor(item) {
    const p = item && item.poshmarkLabel;
    if (p && typeof p === 'object' && (p.weightLb == null || isFinite(Number(p.weightLb)))) {
      return { surchargeUsd: p.surchargeUsd == null ? null : Number(p.surchargeUsd), fullLabelCost: p.fullLabelCost === true, weightLb: p.weightLb == null ? null : Number(p.weightLb), source: p.source || 'none' };
    }
    return { surchargeUsd: null, fullLabelCost: false, weightLb: null, source: 'none' };
  }
  // True when Poshmark will deduct something for this item's label (over 5 lb). Pure.
  function poshLabelHasDeduction(info) {
    return !!info && (info.fullLabelCost === true || (info.surchargeUsd != null && info.surchargeUsd > 0));
  }
  const POSH_LABEL_COSTS_TEXT = 'Poshmark\'s prepaid label covers up to 5 lb; heavier labels cost $5 (5-10 lb), $10 (10-15 lb) or $15 (15-25 lb), and over 25 lb Poshmark deducts the full shipping cost.';
  // What Poshmark deducts, as a sentence ending in a period. Pure.
  function poshLabelDeductionSentence(info) {
    if (info.fullLabelCost) {
      return info.surchargeUsd != null
        ? 'Poshmark will deduct the full shipping cost from your earnings when this sells, about $' + info.surchargeUsd.toFixed(2) + ' (USPS estimate).'
        : 'Poshmark will deduct the full USPS shipping cost from your earnings when this sells.';
    }
    return 'Poshmark will deduct $' + Number(info.surchargeUsd || 0).toFixed(2) + ' from your earnings when this sells.';
  }
  // The heads-up shown while filling an item over 5 lb. '' for 5 lb and under or no weight. Plain text, pure.
  function poshLabelHeadsUpText(info) {
    if (!poshLabelHasDeduction(info) || info.weightLb == null) return '';
    const from = info.source === 'organizer' ? 'from your saved package weight' : 'estimated';
    return 'Heads up: this item ships at ' + Number(info.weightLb).toFixed(1) + ' lb (' + from + '). ' + POSH_LABEL_COSTS_TEXT + ' ' +
      poshLabelDeductionSentence(info) + (info.fullLabelCost || Number(info.surchargeUsd) >= 15 ? ' Over 15 lb, ship it in more than one box if you can.' : '');
  }
  // Run-summary line for an item that will carry a deduction. '' otherwise. Pure.
  function poshLabelRunNote(info) {
    if (!poshLabelHasDeduction(info) || info.weightLb == null) return '';
    return (info.fullLabelCost
      ? (info.surchargeUsd != null ? 'Poshmark will deduct the full shipping cost, about $' + info.surchargeUsd.toFixed(2) + ' (USPS estimate)' : 'Poshmark will deduct the full USPS shipping cost')
      : 'Poshmark will deduct $' + Number(info.surchargeUsd || 0).toFixed(2)) + ' from your earnings for the heavier label (' + Number(info.weightLb).toFixed(1) + ' lb).';
  }
  function setPoshLabelNote(item) {
    const text = poshLabelHeadsUpText(poshLabelInfoFor(item));
    poshLabelNoteHtml = text ? '<div id="fas-posh-label-note" style="margin-top:8px;padding-top:6px;border-top:1px solid #3a4842;font-size:12px;color:#ffcf7a">' + escapeHtml(text) + '</div>' : '';
    if (text) tInfo('posh_label_cost', text, { surchargeUsd: poshLabelInfoFor(item).surchargeUsd, weightLb: poshLabelInfoFor(item).weightLb });
  }

  // 1.0.71 (2026-10-27, Patrick): the 1.0.59 retry ladder (shorter description, then first photo only) and the 1.0.69/1.0.70
  // auto-certify click are gone. On the FIRST flag the full, original form and Poshmark's dialog are left exactly as they are for
  // the organizer: FindA.Sale never clicks Publish Listing or Delete Listing inside a flag dialog. 1.0.72: Poshmark's listing
  // screen (the flag box and the second "Publish Listing" confirm box after it) still asks the seller to confirm the item is
  // under 10 lb and fits a Priority Mail box, so the overlay never tells anyone to ignore that.
  // While an item is held, a marker in sessionStorage (this tab only) remembers it, so if Poshmark hard-navigates after the
  // organizer clicks Publish Listing, the next page load still checks the closet and records the item as listed with its id.
  const POSH_FLAG_HOLD_KEY = 'fasPoshFlagHold';
  const POSH_FLAG_HOLD_TTL_MS = 30 * 60 * 1000;
  function writePoshFlagHoldState(itemId, kind) {
    try { sessionStorage.setItem(POSH_FLAG_HOLD_KEY, JSON.stringify({ id: itemId, kind: kind, at: Date.now() })); } catch (e) {}
  }
  function clearPoshFlagHoldState() {
    try { sessionStorage.removeItem(POSH_FLAG_HOLD_KEY); } catch (e) {}
  }
  // The hold marker for this item if it is younger than POSH_FLAG_HOLD_TTL_MS, else null. Pure apart from the read.
  function poshFlagHoldFor(raw, itemId, now) {
    let v = null;
    try { v = JSON.parse(raw || 'null'); } catch (e) { v = null; }
    if (!v || typeof v !== 'object' || v.id !== itemId || typeof v.at !== 'number') return null;
    return (now - v.at >= 0 && now - v.at < POSH_FLAG_HOLD_TTL_MS) ? v : null;
  }
  function readPoshFlagHoldState(itemId) {
    let raw = null;
    try { raw = sessionStorage.getItem(POSH_FLAG_HOLD_KEY); } catch (e) { raw = null; }
    return poshFlagHoldFor(raw, itemId, Date.now());
  }
  // 1.0.71: this tab held this item behind a Poshmark flag and then the page changed (Poshmark hard-navigates after Publish Listing
  // or Delete Listing). Settle it from the live closet BEFORE anything is filled again: live means the organizer published it, so it
  // is recorded as listed with its Poshmark id exactly like a normal publish; not live means they deleted or abandoned it, so it is
  // skipped like the Skip button (never re-filled, which would only raise the same flag). Resolves true when it handled the item.
  async function poshResolveFlagHoldAfterReload(queued, hold) {
    const item = queued.item;
    tStep('Checking the flagged item', 'This item was waiting on Poshmark\'s flag box and the page changed, so checking your closet for it before anything else');
    let dup = null;
    const seen = [];
    for (let attempt = 0; attempt < 4 && !dup; attempt++) {
      await sleep(attempt === 0 ? 2000 : 4000);   // the closet can lag the publish by a few seconds
      let r = null;
      try { r = await fasPoshClosetDupCheck(item); } catch (e) { r = null; }
      seen.push(r ? r.state : 'failed');
      if (r && r.state === 'dup') dup = r;
    }
    if (!dup && seen.every((x) => x === 'failed')) {
      tWarn('flag_hold_resume_unknown', 'Could not read your closet to see whether you published the flagged item; leaving it for you', { checks: seen });
      overlayWarn('Could not check your Poshmark closet for <b>' + escapeHtml(item.title) + '</b>, which Poshmark had flagged. If you published it, it will be recognised as listed next time.' + button('fas-posh-close', 'Close', false));
      closeBtnHandler();
      return true;
    }
    clearPoshFlagHoldState();
    if (!dup && /^\/create-listing(\/|$)/.test(String(location.pathname || ''))) {
      // A fresh create-listing page with nothing live (a reload, or a released "Try again"): fill it normally. If Poshmark flags it
      // again it is held again.
      tInfo('flag_hold_resume_retry', 'The flagged item is not in your closet and this is a fresh listing form, so filling it again', { kind: hold.kind || null });
      return false;
    }
    clearPoshPublishAttemptState();
    clearPoshNavRetryState();
    const more = (queued.index + 1) < queued.total;
    const autoNext = more && queued.autoPublish !== false;
    if (dup) {
      const C = (typeof self !== 'undefined' && self.FAS_LISTING_REF) || null;
      const pick = (C && typeof C.pickPostedListing === 'function') ? C.pickPostedListing('POSHMARK', dup.live || [], !!dup.truncated) : { ref: null };
      const ref = pick.ref ? { remoteListingId: pick.ref.remoteListingId, remoteListingUrl: pick.ref.remoteListingUrl } : await fasListingRef('POSHMARK', 1500);
      tOk('You clicked Publish Listing on Poshmark and the listing is live in your closet', { hasId: !!(ref && ref.remoteListingId), kind: hold.kind || null });
      await fasPoshMarkListed(item.id, ref);
      await fasPoshAdvance(item.id);
      const labelNote = poshLabelRunNote(poshLabelInfoFor(item));
      if (labelNote) { try { await chrome.runtime.sendMessage({ type: 'recordPoshmarkRunNote', title: item.title, note: labelNote }); } catch (e) {} }
      tEnd('Published by you after Poshmark\'s flag; recorded as listed', {});
    } else {
      tInfo('flag_skipped', 'The flagged item is not in your closet after the page changed, so it was skipped', { kind: hold.kind || null, checks: seen });
      await fasPoshAdvance(item.id, hold.kind === 'prohibited' ? 'flag_prohibited' : 'flag_oversized');
      tEnd('Skipped the flagged item', {});
    }
    const msg = '<b>FindA.Sale</b><div style="margin-top:6px">' + (dup ? 'Recorded <b>' + escapeHtml(item.title) + '</b> as listed on Poshmark (you published it from Poshmark\'s box).' : 'Skipped <b>' + escapeHtml(item.title) + '</b> (Poshmark flagged it and it is not in your closet).') + '</div>';
    if (autoNext) {
      overlay(msg + '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Auto-publish is on -- moving to the next item...</div>');
      await humanPause(1500, 2500);
      await navigateToPoshmarkCreateListing();
      return true;
    }
    overlay(msg + (more ? button('fas-posh-next', 'Next item &#9654;', true) : '') + button('fas-posh-close', 'Close', false));
    const next = document.getElementById('fas-posh-next');
    if (next) next.onclick = async () => { await navigateToPoshmarkCreateListing(); };
    closeBtnHandler();
    return true;
  }

  // 1.0.72 (2026-10-27, Patrick, live on 1.0.71): while a flag hold waits, nothing FindA.Sale draws may sit over Poshmark's box or
  // the second "Publish Listing" confirm box after it. The centered problem modal is not shown for a flag (tProblem noModal), any
  // stray one is removed, the corner bar moves beside, below or above the box (or under it by z-index when the window has no free
  // space), and the trace panel is hidden while it would overlap. Re-run every second of the hold; poshRestoreOwnUi() undoes it.
  // Pure: where the bar can go for a dialog rect d in a vw x vh viewport. 'default' = no dialog; 'none' = no free space.
  function poshPlaceClearOfDialog(d, vw, vh) {
    const M = 16, GAP = 16, MINW = 220, MINH = 120;
    if (!d) return { side: 'default' };
    const rightW = vw - d.right - GAP - M;
    if (rightW >= MINW) return { side: 'right', maxWidth: Math.min(360, Math.floor(rightW)) };
    const leftW = d.left - GAP - M;
    if (leftW >= MINW) return { side: 'left', maxWidth: Math.min(360, Math.floor(leftW)) };
    const belowH = vh - d.bottom - GAP - M;
    if (belowH >= MINH) return { side: 'below', maxHeight: Math.floor(belowH) };
    const aboveH = d.top - GAP - M;
    if (aboveH >= MINH) return { side: 'above', maxHeight: Math.floor(aboveH) };
    return { side: 'none', zIndex: Math.max(0, (Number(d.z) || 1) - 1) };
  }
  function poshRectsOverlap(a, b) { return !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom; }
  // The visible Poshmark dialog box: the largest dialog-like element that is not a full-screen wrapper or backdrop. Null if none.
  function poshFindVisibleDialog() {
    const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
    let best = null;
    for (const el of Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal-dialog, .modal-content, .modal, [class*="modal"]'))) {
      if (el.closest && el.closest('#fas-poshmark-bar, #fas-trace-host')) continue;
      let r = null;
      try { r = el.getBoundingClientRect(); } catch (e) { r = null; }
      if (!r || r.width < 80 || r.height < 60) continue;
      if (vw && vh && r.width * r.height >= 0.9 * vw * vh) continue;
      if (String(el.innerText || '').trim().length < 10) continue;
      if (best && r.width * r.height <= best.area) continue;
      let z = 0;
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        try { const v = parseInt(getComputedStyle(n).zIndex, 10); if (isFinite(v) && v > z) z = v; } catch (e) {}
      }
      best = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, area: r.width * r.height, z: z };
    }
    return best;
  }
  function poshResetBarStyle() {
    if (!bar) return;
    const s = bar.style;
    s.left = 'auto'; s.top = 'auto'; s.right = '16px'; s.bottom = '16px'; s.maxWidth = '360px'; s.maxHeight = 'none'; s.overflow = ''; s.zIndex = '2147483647';
  }
  function poshKeepOwnUiClearOfDialog() {
    const d = poshFindVisibleDialog();
    const host = document.getElementById('fas-trace-host');
    const sr = host ? (host.shadowRoot || host) : null;
    if (d && sr) { try { const m = sr.querySelector('.mask'); if (m) m.remove(); } catch (e) {} }
    if (bar) {
      poshResetBarStyle();
      const p = poshPlaceClearOfDialog(d, window.innerWidth || 0, window.innerHeight || 0);
      const s = bar.style;
      if (p.side === 'right') s.maxWidth = p.maxWidth + 'px';
      else if (p.side === 'left') { s.right = 'auto'; s.left = '16px'; s.maxWidth = p.maxWidth + 'px'; }
      else if (p.side === 'below') { s.maxHeight = p.maxHeight + 'px'; s.overflow = 'auto'; }
      else if (p.side === 'above') { s.bottom = 'auto'; s.top = '16px'; s.maxHeight = p.maxHeight + 'px'; s.overflow = 'auto'; }
      else if (p.side === 'none') s.zIndex = String(p.zIndex);
    }
    if (host) {
      host.style.display = '';
      if (d) {
        let pr = null;
        try { const panel = sr && sr.querySelector('.p'); pr = panel ? panel.getBoundingClientRect() : null; } catch (e) { pr = null; }
        if (pr && poshRectsOverlap(pr, d)) host.style.display = 'none';
      }
    }
    poshDockLayout();
  }
  // The width / layer chosen above stands; fas-dock.js picks the final spot, clear of the dialog and of Poshmark's buttons.
  function poshDockLayout() { try { if (typeof FAS_DOCK !== 'undefined') FAS_DOCK.layout(); } catch (e) { /* placement only */ } }
  function poshRestoreOwnUi() {
    poshResetBarStyle();
    try { const host = document.getElementById('fas-trace-host'); if (host) host.style.display = ''; } catch (e) {}
    poshDockLayout();
  }

  // 1.0.56 (Patrick): when Poshmark's validator flags a listing, do NOT silently move on. Tell the person plainly that they can
  // publish it themselves if they are sure it is allowed (Publish Listing in Poshmark's box is their own statement to Poshmark; FindA.Sale never clicks
  // it), or skip it and carry on with the queue so they can look at it later. If nobody answers for 10 minutes the queue moves on so an
  // unattended auto run is never stuck behind one flagged item. Resolves 'published' | 'skip' | 'close'.
  async function holdForPoshmarkFlagDecision(item, flagKind, index, total) {
    const more = (index + 1) < total;
    const what = flagKind === 'prohibited' ? 'a possibly prohibited item' : 'a possibly oversized item';
    let decision = '';
    const advice = flagKind === 'prohibited'
      ? '<div style="margin-top:6px;font-size:12px;color:#cfe3d6">If you are sure this item is allowed on Poshmark, click <b>Publish Listing</b> (or <b>Certify Listing</b>) in Poshmark\'s box to publish it. If Poshmark then asks you to confirm in a second box, click <b>Publish</b> there. That is your own statement to Poshmark, so FindA.Sale never clicks it for you. Otherwise skip it.</div>'
      : '<div style="margin-top:6px;font-size:12px;color:#cfe3d6">Poshmark\'s listing screen asks you to confirm the item is under 10 lb and fits a Priority Mail box. Over 5 lb, the label upgrade costs come out of your earnings ($5 for 5-10 lb). Poshmark\'s shipping help also describes labels up to 15 lb ($10 for 10-15 lb), but its listing screen still says 10 lb, so only confirm if the item really is under 10 lb.</div>' +
        '<div style="margin-top:6px;font-size:12px;color:#cfe3d6">If it is, click <b>Publish Listing</b> in Poshmark\'s box. Poshmark then asks you to confirm in a second box; click <b>Publish</b> there. That is your own statement to Poshmark, so FindA.Sale never clicks it for you. Otherwise click Skip.</div>';
    overlay('<b>FindA.Sale</b><div style="margin-top:6px;font-size:13px;color:#ffcf7a">Poshmark flagged <b>' + escapeHtml(item.title) + '</b> as ' + what + '.</div>' + advice +
      button('fas-posh-skip', more ? 'Skip this item and continue the queue' : 'Skip this item', true) + button('fas-posh-close', 'Stop here', false) +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">' + (more ? 'If you do nothing, the queue moves on to the next item in 10 minutes. ' : '') + 'Item ' + (index + 1) + ' of ' + total + '</div>');
    const skipBtn = document.getElementById('fas-posh-skip');
    const closeBtn = document.getElementById('fas-posh-close');
    if (skipBtn) skipBtn.onclick = () => { decision = 'skip'; };
    if (closeBtn) closeBtn.onclick = () => { decision = 'close'; if (bar) bar.remove(); };
    const keepClear = () => { try { if (typeof poshKeepOwnUiClearOfDialog === 'function') poshKeepOwnUiClearOfDialog(); } catch (e) {} };
    keepClear(); // 1.0.72: same task as the overlay() draw above, so the bar never paints over Poshmark's box
    // 1.0.68: say which item is waiting, so the log shows what the queue is held behind.
    tInfo('flag_hold_waiting', 'Waiting up to 10 minutes for a decision on "' + String(item.title || '').slice(0, 60) + '" (' + flagKind + ', item ' + (index + 1) + ' of ' + total + ')', { itemId: item.id, kind: flagKind, index: index, total: total });
    const deadline = Date.now() + 10 * 60 * 1000;
    while (!decision && Date.now() < deadline) {
      await sleep(1000);
      if (decision) break;
      keepClear(); // Poshmark's second "Publish Listing" confirm box can appear at any moment
      if (!looksLikeSellForm()) {
        // The form went away: either the person clicked Publish Listing and Poshmark published, or they deleted the listing. The closet decides.
        let live = false;
        for (let a = 0; a < 3 && !live; a++) {
          await sleep(3000);
          let r = null;
          try { r = await fasPoshClosetDupCheck(item); } catch (e) { r = null; }
          if (r && r.state === 'dup') live = true;
        }
        decision = live ? 'published' : 'skip';
      }
    }
    if (!decision) tWarn('flag_hold_timeout', 'No answer in 10 minutes for "' + String(item.title || '').slice(0, 60) + '"; skipping it and moving on', { itemId: item.id, kind: flagKind, index: index, total: total });
    try { if (typeof poshRestoreOwnUi === 'function') poshRestoreOwnUi(); } catch (e) {}
    // 1.0.68: a timeout always skips (advances the queue, even on the last item) so the run never stays held behind one flagged item.
    return decision || 'skip';
  }

  async function doPoshmarkAutoPublish(item, index, total, fillResult) {
    const photosOk = fillResult.photosOk;
    let publishBtn = findPoshmarkPublishButton();
    if (!publishBtn) {
      const nextBtn = findPoshmarkNextButton();
      if (nextBtn) {
        tStep('Moving to the review step', 'Poshmark shows the final List button only after Next, so clicking Next');
        overlay('<b>FindA.Sale</b> - advancing to the review step...');
        await humanPause(400, 800);
        // BUG FIX 2026-09-01 (S-EXT-POSHMARK-PRICE-EMPTY-ROUND-3) -- one last re-check-and-refill
        // right before leaving the fill-form page, closing the gap described in
        // ensurePoshmarkPriceHolds()'s own comment above (async photo-processing / any other
        // in-page effect that runs after fillListing()'s own end-of-fill check already passed).
        // Still on the same page/DOM as that check, so this reuses the exact same confirmed-real
        // selector -- no new selector risk introduced.
        await ensurePoshmarkPriceHolds(item, fillResult.fieldNotes, 'right before advancing past Next');
        realClick(nextBtn);
        // A real security/verification screen can appear after advancing, same as everywhere else
        // in this file -- never attempt to click through one.
        if (looksLikeInterstitial()) {
          tProblem({ code: 'interstitial_after_next', title: 'Poshmark is asking for a security check', what: 'A verification screen appeared after clicking Next.', why: 'FindA.Sale never tries to solve these checks; only you can.', next: 'The listing was not published. Finish the check and complete this listing by hand.' });
          overlayWarn('Poshmark is showing a verification/security screen. FindA.Sale never attempts to solve this -- please complete it yourself, then finish this listing manually.' + button('fas-posh-close', 'Close', false));
          closeBtnHandler();
          return;
        }
        publishBtn = await waitForPoshmarkFinalPublishButton(4000);
      }
    }
    if (!publishBtn) {
      // Auto-publish is on but the final button couldn't be reached (UNVERIFIED selector/flow,
      // file header) -- never guess past this; fall back to the exact same manual-review path as
      // autoPublish=false. Whatever step Next already advanced to (if any) is left exactly as-is
      // for the organizer to finish.
      tProblem({ code: 'publish_button_not_found', title: 'Could not find the final List button', what: 'The form was filled but Poshmark\'s final List this item button could not be found, so auto-publish stopped.', why: 'A required field may still be empty (Poshmark blocks Next until it is filled), or Poshmark changed its page.', next: 'Nothing was published. Review the form, fix anything highlighted and click List this item yourself.', ctx: { notes: (fillResult.fieldNotes || []).length, photosOk: !!photosOk } });
      tEnd('Stopped: final List button not found; left for you to finish', {});
      showReviewOverlay(item, index, total, photosOk, fillResult.fieldNotes);
      return;
    }
    // CLOSET-TITLE DUPLICATE GUARD, second pass (2026-10-16): right before the real click, re-check the live closet by exact title.
    tStep('Last duplicate check', 'Looking at your live Poshmark closet one more time so this item is not published twice');
    const preClick = await fasPoshClosetDupCheck(item);
    poshMarkClosetClear(item.id, preClick.state === 'clear');
    if (preClick.state === 'dup') { await poshSkipAsDuplicate(item, index, total, true, preClick, 'before publish click'); return; }
    if (preClick.state === 'failed') tWarn('closet_check_failed', 'Could not check your closet for duplicates before publishing (' + preClick.reason + '); continuing without it', { stage: 'before publish click', reason: preClick.reason });
    else tOk('No live copy found in your closet');
    tStep('Publishing', 'Clicking Poshmark\'s List this item button');
    overlay('<b>FindA.Sale</b> - publishing <b>' + escapeHtml(item.title) + '</b>...');
    await humanPause(500, 900);
    // BUG FIX 2026-08-29 (S-EXT-POSHMARK-DUPLICATE-PUBLISH-CLICK) -- write the local duplicate-click
    // guard marker RIGHT BEFORE the real click, the single riskiest instant for a context-destroying
    // navigation to follow (see this marker's own definition/comment above for the full incident).
    writePoshPublishAttemptState(item.id);
    realClick(publishBtn);
    // BUG FIX 2026-08-31 (Patrick live report: stuck on the 2nd "Publish Listing" confirmation
    // modal with the "couldn't confirm it went through" toast already shown): 6000ms left almost
    // no real-world margin for the Fragile Item modal chain -- 2 sequential dismiss cycles, each
    // a humanPause(300,600) + click + the outer loop's own sleep(400), plus normal Poshmark
    // render/network slop -- so a legitimately-in-progress chained dismissal could still be
    // running when the old 6s window expired, surfacing the honest-but-wrong "unverified" bail-out
    // overlay while a real second modal sat on screen untouched. Widened to give 2 full chained
    // modal dismissals real headroom without making a genuinely-stuck run wait unreasonably long
    // before falling back to the organizer.
    let published = await waitForPoshmarkPublishConfirmation(15000);
    if (!published) {
      // ROOT CAUSE (2026-10-17): this used to give up here with the item NOT recorded and the queue NOT advanced even when Poshmark HAD
      // accepted the listing (confirmation slower than 15 s, fragile-item modals, a reload). The next attempt for the same item (queue
      // resume, reopened tab after the 45 s marker expired, re-queue from the popup or the auto-list poll) then published it again, and again.
      // Settle the ambiguity with evidence from Poshmark itself: re-read the live closet a few times. A live exact-title listing means the
      // item is on Poshmark, so it is recorded as listed and moves on instead of being left open for another publish.
      tStep('Confirming in your closet', 'Poshmark did not show a confirmation, so the live closet is checked before anything could be posted again');
      const seen = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        await sleep(attempt === 0 ? 3000 : 5000);
        let r = null;
        try { r = await fasPoshClosetDupCheck(item); } catch (e) { r = null; }
        seen.push({ state: r ? r.state : 'failed' });
        if (r && r.state === 'dup') break;
      }
      const verdict = (typeof self !== 'undefined' && self.FAS_LISTING_REF && self.FAS_LISTING_REF.unconfirmedPublishVerdict) ? self.FAS_LISTING_REF.unconfirmedPublishVerdict(seen) : { published: false, reason: 'helper_missing' };
      tInfo('publish_unconfirmed_closet', 'Closet re-check after the unconfirmed publish: ' + verdict.reason, { verdict: verdict.reason, checks: seen.map((c) => c.state) });
      if (verdict.published) { published = true; tOk('The listing is live in your closet, so it is treated as published'); }
    }
    if (!published) {
      // 1.0.45/1.0.51: Poshmark's validator can pop "flagged your listing as a potential oversized item" or "... potential prohibited
      // item ... certify this listing". Both are definite refusals, not unknown outcomes, so they are reported as such and the queue
      // moves on instead of leaving the run stuck on an unrecognised modal. The prohibited-item one asks the SELLER to certify the
      // listing; that is an attestation only the person can make, so it is never clicked.
      let flagText = '';
      let flagKind = '';
      try {
        // 1.0.52: take the SMALLEST matching element (a "modal"-classed page wrapper also matches and starts with unrelated page text), and
        // classify on its full text BEFORE trimming, so a long wrapper can never push the word "prohibited" past the cut.
        const dlg = Array.from(document.querySelectorAll('[role="dialog"], .modal, [class*="modal"]')).map((d) => (d.innerText || '').replace(/\s+/g, ' ').trim()).filter((t) => /potential (oversized|prohibited) item|certify this listing/i.test(t)).sort((a, b) => a.length - b.length)[0];
        if (dlg) {
          // 1.0.54: classify on the headline phrase only. Both dialogs carry a Certify button and mention the Prohibited Items Policy.
          const head = dlg.match(/flagged your listing as a potential (oversized|prohibited) item/i);
          flagKind = head ? head[1].toLowerCase() : (/potential prohibited item/i.test(dlg) ? 'prohibited' : 'oversized');
          const at = dlg.search(/problem detected|whoops|potential (oversized|prohibited) item/i);
          flagText = dlg.slice(at > 0 ? at : 0).slice(0, 700);
        }
      } catch (e) {}
      if (flagText) {
        clearPoshPublishAttemptState();
        // 1.0.71: hold on the FIRST flag with the full, original form. No cut-down retry, and never a click inside the dialog.
        writePoshFlagHoldState(item.id, flagKind);
        tInfo('flag_hold', 'Poshmark flagged this item as ' + flagKind + '; leaving the full form and Poshmark\'s box for you to decide', { kind: flagKind, dialog: flagText, descLen: (item.description || '').length, photos: Array.isArray(item.photoUrls) ? item.photoUrls.length : 0 });
        // 1.0.72 (2026-10-27, Patrick, live on 1.0.71): noModal. The centered problem modal sat right on top of Poshmark's box and
        // blocked the Publish Listing click; the problem is still logged (trace + backend) and the corner bar explains everything.
        if (flagKind === 'prohibited') {
          tProblem({ noModal: true, code: 'poshmark_prohibited_flag', title: 'Poshmark flagged this item as possibly prohibited', what: 'Poshmark showed "potential prohibited item" and asked the seller to certify the listing. It would not publish without that.', why: 'Its validator went by the category, title or brand. FindA.Sale never certifies a listing for you, because that is your statement to Poshmark.', next: 'The item was NOT marked listed and stays available for your other marketplaces. If you are sure it is allowed, click Certify Listing on Poshmark yourself; otherwise skip it and the queue continues.', ctx: { dialog: flagText, item: { path: item.poshmarkCategoryPath || null, category: item.category || null, price: item.price != null ? item.price : null, photos: Array.isArray(item.photos) ? item.photos.length : (Array.isArray(item.photoUrls) ? item.photoUrls.length : null), titleLen: (item.title || '').length, descLen: (item.description || '').length } } });
        } else {
          tProblem({ noModal: true, code: 'poshmark_oversized', title: 'Poshmark flagged this item as possibly oversized', what: 'Poshmark flagged the listing as a potential oversized item and is waiting for the seller to choose Delete Listing or Publish Listing.', why: 'Its validator went by the package size or category on the listing. Check the dimensions saved on this item; small items with wrong dimensions trigger it.', next: 'The item was NOT marked listed and stays available for your other marketplaces. Poshmark\'s listing screen asks the seller to confirm the item is under 10 lb and fits a Priority Mail box. If it really is, click Publish Listing in Poshmark\'s box, then Publish in the second confirm box; otherwise click Skip and the queue continues.', ctx: { dialog: flagText, item: { path: item.poshmarkCategoryPath || null, category: item.category || null, price: item.price != null ? item.price : null, photos: Array.isArray(item.photos) ? item.photos.length : (Array.isArray(item.photoUrls) ? item.photoUrls.length : null), titleLen: (item.title || '').length, descLen: (item.description || '').length } } });
        }
        try { await chrome.runtime.sendMessage({ type: 'advancePoshmarkQueue', itemId: item.id, flagged: flagKind, flagOnly: true }); } catch (e) {}
        const decision = await holdForPoshmarkFlagDecision(item, flagKind, index, total);
        if (decision === 'published') {
          published = true;
          tOk('You clicked Publish Listing on Poshmark and it went live');
        } else if (decision === 'skip') {
          tInfo('flag_skipped', 'Skipped the flagged item and moved on', { kind: flagKind });
          clearPoshFlagHoldState();
          await fasPoshAdvance(item.id, flagKind === 'prohibited' ? 'flag_prohibited' : 'flag_oversized');
          if ((index + 1) < total) {
            overlayInfo('Skipped <b>' + escapeHtml(item.title) + '</b>. Moving to the next item...');
            await humanPause(600, 1200);
            await navigateToPoshmarkCreateListing();
          } else {
            clearPoshNavRetryState();
            overlayInfo('Skipped <b>' + escapeHtml(item.title) + '</b>. That was the last item in the queue.' + button('fas-posh-close', 'Close', false));
            closeBtnHandler();
          }
          return;
        } else {
          return;
        }
      }
    }
    if (!published) {
      // Deliberately NOT clearing the publish-attempt marker here -- this is exactly the ambiguous
      // case the marker exists to protect against: we don't actually know whether the click went
      // through, so a future page load (e.g. this same tab bouncing afterward) must still see it.
      tProblem({ code: 'publish_unconfirmed', title: 'Could not confirm the listing went live', what: 'List this item was clicked, but the form never went away, so FindA.Sale cannot tell whether Poshmark accepted it.', why: 'Poshmark may be showing an error or an extra confirmation the extension did not recognise.', next: 'The queue was NOT advanced and the item was NOT marked listed. Check your Poshmark closet; if it is there, it will be recognised as already listed next time.', ctx: { waitedMs: 15000 } });
      overlayWarn('Clicked <b>List this item</b> but couldn\'t confirm it went through (UNVERIFIED selector/confirmation signal) -- please check this listing on Poshmark yourself before assuming it posted.' + button('fas-posh-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    // Publish confirmed -- this exact attempt's outcome is now known, so the guard's job for THIS
    // click is done (a later click for a DIFFERENT item id will never match this marker anyway, but
    // clearing here keeps the marker's lifecycle honest -- "live only while genuinely ambiguous").
    clearPoshPublishAttemptState();
    clearPoshFlagHoldState();
    tOk('Poshmark accepted the listing');
    tStep('Telling FindA.Sale', 'Recording that this item is now listed on Poshmark so it is not posted again');
    const postedRef = await fasPoshCaptureFromCloset(item, await fasListingRef('POSHMARK', 3000));
    tInfo('listing_ref', postedRef.remoteListingId ? 'Captured the new Poshmark listing id' : 'Could not read the new listing id from the page (backend will fill it in later)', { hasId: !!postedRef.remoteListingId, hasUrl: !!postedRef.remoteListingUrl });
    await fasPoshMarkListed(item.id, postedRef);
    await fasPoshAdvance(item.id);
    // Record a run note (never blocks) for every field this run had to guess, skip, or couldn't
    // set -- see this function's own header comment. fillResult.fieldNotes already covers the
    // "Category never committed at all" and Size/Color cases (fillListing above); a confidently-
    // committed-but-guessed Category (fell back to a department default or "Other") is a separate
    // case only known here.
    const runNotes = fillResult.fieldNotes ? fillResult.fieldNotes.slice() : [];
    // 1.0.71: list the Poshmark label deduction for this item in the run summary.
    const labelNote = poshLabelRunNote(poshLabelInfoFor(item));
    if (labelNote) runNotes.push(labelNote);
    if (fillResult.categoryCommitted && !fillResult.categoryConfident) {
      runNotes.push('Category was guessed (no clear match on Poshmark\'s taxonomy) -- double-check it.');
    }
    for (const note of runNotes) {
      try { await chrome.runtime.sendMessage({ type: 'recordPoshmarkRunNote', title: item.title, note: note }); } catch (e) {}
    }
    tEnd('Published to Poshmark' + (runNotes.length ? ' with ' + runNotes.length + ' note(s) to double-check' : ''), { notes: runNotes.length });
    const more = (index + 1) < total;
    // BUG FIX 2026-08-28 (S-EXT-POSHMARK-AUTOPUBLISH-STALL, Patrick live report: "poshmark
    // extension is only pushing one item at a time not multiples"): this function only runs when
    // autoPublish is true (see run()'s call site), so a mid-run item must never wait on a manual
    // click to continue -- that defeats the entire point of auto-publish. Previously this always
    // rendered a "Next item" button and only navigated on click, silently stalling every run after
    // item 1. Now: auto-navigate to the next item when one remains; only the LAST item in the run
    // shows the run-notes summary + a Close button, since that's genuinely the end of the run.
    if (more) {
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Published <b>' + escapeHtml(item.title) + '</b>.</div>' +
        '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Auto-publish is on -- moving to the next item...</div>' +
        '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
      await humanPause(600, 1200);
      await navigateToPoshmarkCreateListing();
      return;
    }
    // This item's create-listing attempt reached a genuine terminal state (published, no more
    // items) -- clear the bounce-retry marker so it can't leak into some unrelated future page load.
    clearPoshNavRetryState();
    clearPoshPublishAttemptState();
    let summaryHtml = '';
    let notes = [];
    try {
      const res = await chrome.runtime.sendMessage({ type: 'getPoshmarkRunNotes' });
      notes = (res && res.notes) || [];
    } catch (e) {}
    if (notes.length) {
      summaryHtml = '<div style="margin-top:8px;font-size:12px;color:#ffcf7a">' + notes.length + ' item' + (notes.length === 1 ? '' : 's') + ' published this run with something worth double-checking:' +
        '<ul style="margin:4px 0 0 16px;padding:0">' + notes.map((n) => '<li>' + escapeHtml(n.title) + ' -- ' + escapeHtml(n.note) + '</li>').join('') + '</ul></div>';
    }
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Published <b>' + escapeHtml(item.title) + '</b>.</div>' +
      summaryHtml +
      button('fas-posh-close', 'Close', false) +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
    closeBtnHandler();
  }

  // BUG FIX 2026-08-31 (Patrick live report: run stuck on Poshmark's own "title field may not be
  // greater than 80 characters" validation error, tab shared directly -- confirmed live via DB
  // query, title was genuinely 85 characters, no guessing): this file never capped Title length at
  // all before typing it in, so any item whose real title exceeds Poshmark's real 80-char hard
  // limit silently blocked Next with zero warning, same "silent required-field block" shape as the
  // Price bug fixed earlier this session. Poshmark's own limit confirmed live via the exact error
  // text and character counter shown on the real form. Truncates at a clean word boundary when one
  // falls within the last 15 characters (avoids an ugly mid-word cut); otherwise hard-cuts at 80.
  function truncatePoshmarkTitle(title) {
    const MAX = 80;
    const t = String(title == null ? '' : title);
    if (t.length <= MAX) return t;
    const cut = t.slice(0, MAX);
    const lastSpace = cut.lastIndexOf(' ');
    return (lastSpace > MAX - 15 ? cut.slice(0, lastSpace) : cut).trimEnd();
  }

  // 2026-10-29 (owner-approved): Poshmark's own form validator flags titles containing "Cartridge" as a "potential prohibited
  // item" (vape cartridges). Evidence: FAS_FLOW_DIAG poshmark_prohibited_flag on Neo Geo MVS arcade cartridges, while Neo Geo
  // mini marquees in the same category posted fine. Only the title SENT TO POSHMARK changes: whole-word "Cartridge"/"Cartridges"
  // (any case) become "Cart"/"Carts", and a doubled word this creates ("Arcade Cartridge Cartridge," -> "Arcade Cart,") collapses.
  // The FindA.Sale title and every other marketplace are untouched. A title that is really about vaping (vape, e-cig, THC, oil,
  // 510) is left exactly as it is. Kept in step with poshmarkCartTitle in fas-edit-core.js and the backend's poshmarkTitle.ts.
  const POSH_CART_VAPE_RE = /\b(?:vapes?|vaping|vaper|e-?cigs?|e-?cigarettes?|thc|oils?|510)\b/i;
  function poshmarkCartTitle(title) {
    const t = String(title == null ? '' : title);
    if (!/\bcartridges?\b/i.test(t) || POSH_CART_VAPE_RE.test(t)) return t;
    const upper = (w) => w === w.toUpperCase();
    let out = t.replace(/\b(cartridge)(s?)\b/gi, (m, w, pl) => {
      const base = upper(w) ? 'CART' : (w.charAt(0) === 'C' ? 'Cart' : 'cart');
      return base + (pl ? (upper(w) ? 'S' : 's') : '');
    });
    let prev;
    do {
      prev = out;
      out = out.replace(/\b(carts?)\s+(carts?)\b/i, (m, a, b) => (/s$/i.test(a) || !/s$/i.test(b)) ? a : a + (upper(a) ? 'S' : 's'));
    } while (out !== prev);
    return out;
  }
  // The exact title FindA.Sale types into Poshmark's Title field.
  function poshmarkListingTitle(title) { return truncatePoshmarkTitle(poshmarkCartTitle(title)); }

  // BUG FIX 2026-09-01 (S-EXT-POSHMARK-PRICE-EMPTY-ROUND-3, findasale-dev BUG MODE dispatch):
  // Shared helper extracted from the 2026-08-31 end-of-fill Price safety-check below (see that call
  // site's own comment for the original incident). Root-caused as far as the code can confirm
  // without a live account this dispatch: fillListing()'s prior end-of-fill check only guards
  // against Price being cleared by something that runs SYNCHRONOUSLY inside fillListing itself
  // (Category/Brand/Size/Color/Condition/injectPhotos). Reading doPoshmarkAutoPublish (below) shows
  // a second, code-confirmed gap with NO price re-check at all: injectPhotos() only hands photo
  // files/URLs to Poshmark's own upload pipeline -- it cannot wait for Poshmark's own async
  // upload/thumbnail/Smart-Sell-photo-pricing pass to fully finish server-side -- and
  // doPoshmarkAutoPublish() clicks the "Next" button only ~400-800ms after fillListing() returns,
  // with nothing re-verifying Price in that window. This matches the "Missing Price" dialog already
  // caught once live (see showReviewOverlay's own 2026-08-31 comment above) and this dispatch's
  // brief (a still-unexplained 3rd price-empty failure): Price can read correctly at the exact
  // moment fillListing()'s own check runs, then genuinely go empty afterward, with nothing catching
  // it before Poshmark itself validates the form.
  // NOT independently live-confirmed this dispatch -- no way to run the real installed extension
  // against a live Poshmark tab from this environment, and per this project's own standing rule,
  // injecting an equivalent script into an ordinary browser tab does not count as verification for
  // this exact isolated/MAIN-world-sensitive file (see S-EXT-POSHMARK-ISOLATED-WORLD's own history
  // above for why that class of test already produced false confidence here once). This is a strong,
  // code-grounded hypothesis about WHEN the gap exists, not a confirmed root cause of WHY Poshmark
  // clears the field. Extending the same already-shipped, already-proven-safe re-check+refill
  // pattern to the one additional point this dispatch found with zero coverage (immediately before
  // the Next click, see call site below) is a low-risk, purely defensive mitigation of the
  // documented symptom either way -- it only ever re-reads the SAME confirmed-real
  // input[data-vv-name="listingPrice"] selector already proven correct on the fill-form page, never
  // a new or guessed selector, and never invents a price value.
  async function ensurePoshmarkPriceHolds(item, fieldNotes, whenLabel) {
    if (item.price == null || !isFinite(Number(item.price))) return;
    const priceEl = document.querySelector('input[data-vv-name="listingPrice"]') || fieldByLabel('Price') || fieldByLabel('Listing Price');
    const priceNowEmpty = !priceEl || priceEl.value == null || priceEl.value === '';
    if (!priceNowEmpty) return;
    console.warn('[FAS Poshmark] Price was found empty ' + whenLabel + ' (cause still unconfirmed) -- re-filling once more.');
    tWarn('price_cleared', 'Price was found empty ' + whenLabel + '; filling it again', { when: whenLabel, price: item.price });
    const recovered = await fillPoshmarkPrice(String(Math.max(1, Math.round(Number(item.price)))));
    tInfo('price_refill', recovered ? 'Price re-filled' : 'Price re-fill failed', { recovered: !!recovered });
    if (recovered) {
      fieldNotes.push('Price was cleared by something else (' + whenLabel + ') -- caught and re-set to $' + item.price + ' automatically. Double-check it before publishing.');
    } else {
      fieldNotes.push('Price could not be set (technical glitch, not a guess -- value $' + item.price + ' is correct) -- set it yourself and publish.');
    }
  }

  // 2026-10-14 (Patrick: Poshmark was defaulting new listings to Free shipping and not setting quantity).
  // Shipping Discount dropdown (live-DOM verified, read-only): a[data-et-name="shipping_discount_item"] with spans "No Discount" /
  // "$4.99" / "Free". Choose "No Discount" and check the dropdown no longer reads "Free". Quantity: the form has "Single Item"
  // (data-et-name=one) / "Multi Item" (data-et-name=multiple) buttons; a Multi Item choice reveals the quantity input.
  // Both are best-effort and noted in fieldNotes when they do not take -- never block the fill.
  async function ensurePoshmarkShippingAndQuantity(item, fieldNotes) {
    tStep('Shipping discount', 'Setting Shipping Discount to "No Discount" so the buyer pays shipping and the listing does not default to Free shipping');
    try {
      let none = null;
      for (let i = 0; i < 8 && !none; i++) {
        none = Array.from(document.querySelectorAll('a[data-et-name="shipping_discount_item"]')).find((a) => /^\s*no discount\s*$/i.test(a.textContent || ''));
        if (!none) await sleep(500);
      }
      if (none) {
        const wrap = none.closest('.dropdown') || none.parentElement;
        const sel = wrap && wrap.querySelector('.dropdown__selector');
        if (sel) { realClick(sel); await sleep(350); }
        realClick(none); await sleep(500);
        const shown = sel ? String(sel.innerText || '').trim() : '';
        if (/free/i.test(shown)) { fieldNotes.push('Shipping Discount still reads "' + shown.slice(0, 20) + '" -- set it to No Discount yourself before publishing.'); tWarn('shipping_discount_not_set', 'Shipping Discount still reads "' + shown.slice(0, 20) + '" after choosing No Discount', { shown: shown.slice(0, 20) }); }
        else { console.log('[FAS Poshmark] Shipping Discount set to No Discount.'); tOk('Shipping Discount set to No Discount', { shown: shown.slice(0, 20) }); }
      } else {
        fieldNotes.push('Could not find the Shipping Discount options -- check that shipping is not set to Free before publishing.');
        tWarn('shipping_discount_options_missing', 'Could not find the Shipping Discount options on the form', {});
      }
    } catch (e) { console.warn('[FAS Poshmark] shipping step skipped:', e && e.message); tError('shipping_step_error', 'Shipping Discount step hit an error and was skipped', { error: String((e && e.message) || e).slice(0, 160) }); }
    try {
      const qty = self.FAS_QTY ? self.FAS_QTY.itemQuantity(item) : 1;
      if (qty > 1) {
        tStep('Quantity', 'This item has ' + qty + ' in stock, so switching Poshmark to Multi Item and entering the quantity', { qty: qty });
        const multi = document.querySelector('[data-et-name="multiple"]');
        if (multi) { realClick(multi); await sleep(700); }
        const r = self.FAS_QTY ? self.FAS_QTY.fillQuantity(item, { force: true }) : { filled: false };
        if (!r.filled) { fieldNotes.push('Quantity ' + qty + ' could not be entered (' + (r.reason || 'unknown') + ') -- set Multi Item and the quantity yourself.'); tWarn('quantity_not_set', 'Quantity ' + qty + ' could not be entered', { qty: qty, reason: r.reason || 'unknown' }); }
        else tOk('Quantity set to ' + qty);
      } else { tInfo('quantity_single', 'Single item, quantity left at 1', { qty: qty }); }
    } catch (e) { console.warn('[FAS Poshmark] quantity step skipped:', e && e.message); tError('quantity_step_error', 'Quantity step hit an error and was skipped', { error: String((e && e.message) || e).slice(0, 160) }); }
  }

  async function fillListing(item) {
    overlay('<b>FindA.Sale</b> - filling the Poshmark listing form...');
    tStep('Filling the form', 'Going through each section of the Poshmark listing: title, description, price, category, brand, size, color, condition, photos, shipping');
    // fieldNotes declared here (moved up from right before the Price block) so the Title
    // truncation note below can push to it too -- the rest of this function's own fieldNotes-
    // collection block (Category/Size/Color) appears further down.
    const fieldNotes = [];
    const poshCartTitle = poshmarkCartTitle(item.title);
    if (poshCartTitle !== String(item.title == null ? '' : item.title)) {
      fieldNotes.push('Poshmark flags the word "Cartridge" as a possible vape item, so the Poshmark title says "Cart" instead. Your FindA.Sale title is unchanged.');
      tInfo('title_cart_swap', 'Used "Cart" instead of "Cartridge" in the Poshmark title (Poshmark flags "Cartridge" as a possible prohibited vape item)', { before: String(item.title || '').slice(0, 80), after: poshCartTitle.slice(0, 80) });
    }
    const poshTitle = truncatePoshmarkTitle(poshCartTitle);
    if (poshTitle !== poshCartTitle) {
      fieldNotes.push('Title was ' + poshCartTitle.length + ' characters -- Poshmark\'s real limit is 80, so it was trimmed to fit. Double-check the trimmed title reads OK.');
      tWarn('title_trimmed', 'Title was ' + poshCartTitle.length + ' characters; trimmed to fit Poshmark\'s 80-character limit', { originalLen: poshCartTitle.length, newLen: poshTitle.length });
    }
    tStep('Title', 'Typing the item title into the form (Poshmark allows up to 80 characters)', { len: poshTitle.length });
    if (await tryFill('Title', poshTitle, (v) => fillText('Title', v))) tOk('Title set');
    // 2026-10-15 (Patrick: Poshmark stuck on the Camel sign): Poshmark's Description is REQUIRED, and tryFill skips an
    // empty value, so an item with no description left the field blank, Next was refused, and the run dropped to manual
    // review and stopped. An item with no description now gets a plain, truthful fallback built from its own title and
    // condition, and a run note asks the organizer to add real detail.
    let poshDescription = String(item.description == null ? '' : item.description).trim();
    if (!poshDescription) {
      const cond = String(item.conditionRaw || '').trim();
      poshDescription = poshTitle + '.' + (cond ? ' Condition: ' + cond + '.' : '') + ' Please see the photos for details and message me with any questions.';
      fieldNotes.push('This item had no description, so a short one was made from its title and condition -- add real detail on FindA.Sale when you can.');
      tWarn('description_fallback', 'Item has no description; used a short one built from its title and condition because Poshmark requires one', {});
    }
    // 2026-10-17: Poshmark restricts (does not prohibit) electronics: items must be reset to factory settings and signed
    // out of personal accounts before shipping. Surfaced as a non-blocking review hint (never added to the description,
    // so nothing is claimed about the item's state).
    try {
      const elecHint = self.FAS_POSH_ELECTRONICS && self.FAS_POSH_ELECTRONICS.factoryResetHint(item);
      if (elecHint) fieldNotes.push(elecHint);
    } catch (e) { /* hint only, never blocks */ }
    tStep('Description', 'Poshmark requires a description, so entering it now', { len: poshDescription.length });
    if (await tryFill('Description', poshDescription, (v) => fillText('Description', v))) tOk('Description set');
    try { if (self.FAS_QTY) self.FAS_QTY.fillQuantity(item); } catch (e) { /* kits: best-effort Quantity field, never blocks */ }
    if (item.price != null && isFinite(Number(item.price))) {
      tStep('Price', 'Entering the listing price (Poshmark takes whole dollars, minimum $1)', { price: item.price });
      const priceOk = await tryFill('Price', item.price, (v) => fillPoshmarkPrice(String(Math.max(1, Math.round(Number(v))))));
      // BUG FIX 2026-08-22 (S-EXT-POSHMARK-PRICE-ILLEGAL-INVOCATION, Patrick live-console-report):
      // Price is a REQUIRED Poshmark field with a known-correct value already on hand (no guessing
      // needed, unlike Category/Size/Color) -- but a failed fill here silently blocked the rest of
      // the flow with no visible signal, since Poshmark's own required-field validation then
      // refuses to advance past Next, which is what sent this run into the manual-review fallback
      // with no clear reason shown. Now surfaced explicitly in the run summary so it's never a
      // silent stall again.
      if (!priceOk) fieldNotes.push('Price could not be set (technical glitch, not a guess -- value $' + item.price + ' is correct) -- set it yourself and publish.');
      else tOk('Price set to $' + Math.max(1, Math.round(Number(item.price))));
    } else {
      tWarn('price_missing', 'This item has no price, so the Price field was left empty', { price: item.price == null ? null : String(item.price) });
    }
    // Original/MSRP price deliberately skipped -- FindA.Sale carries no such data (never invent).
    // BUG FIX 2026-08-22 (P0, Patrick-directed -- screenshot showed "Please select the category
    // first" stuck under Size after a full fill run): called through pickCategory directly instead
    // of tryFill -- tryFill's own undefined/null/'' guard used to skip Category entirely for an item
    // with no category value, and even when Category DID run, this code proceeded to Size/Color
    // unconditionally regardless of whether Category actually committed. pickCategory now always
    // attempts a fill (falling back to Poshmark's own "Other" category when no real match commits --
    // see its own comment), and Size/Color are skipped with a clear console warning -- instead of
    // being silently attempted and left blocked by Poshmark's own "select category first" message --
    // on the rare case even that fallback fails.
    let categoryCommitted = false;
    // FEATURE 2026-08-22 (S-EXT-AUTOPUBLISH-POLICY): pickCategory now returns {committed, confident}
    // instead of a bare boolean -- see its own comment. categoryConfident is threaded out of this
    // function so run() can refuse to auto-publish a listing whose department was guessed.
    let categoryConfident = false;
    tStep('Category', 'Choosing the closest Poshmark category; Size and Color unlock only after a category is picked', { category: item.category || '' });
    try {
      const genderHintText = [item.title, item.description].filter(Boolean).join(' ');
      const categoryResult = await pickCategory(item.category || '', item.categoryBreadcrumb, genderHintText, item);
      categoryCommitted = !!(categoryResult && categoryResult.committed);
      categoryConfident = !!(categoryResult && categoryResult.committed && categoryResult.confident);
      if (categoryCommitted && categoryConfident) tOk('Category chosen');
      else if (categoryCommitted) tWarn('category_guessed', 'No clear Poshmark category match; used the closest default and flagged it for you to double-check', { category: item.category || '' });
      else tWarn('category_not_committed', 'Could not set a category; Size and Color will be skipped', { category: item.category || '' });
    } catch (e) {
      console.warn('[FAS Poshmark] Field "Category" -- error while filling, skipped:', e && e.message);
      tError('category_error', 'Category step hit an error and was skipped', { error: String((e && e.message) || e).slice(0, 160) });
    }
    // FEATURE 2026-08-22 (S-EXT-POSHMARK-RUN-SUMMARY, Patrick-directed, extends the same
    // report-don't-block philosophy from Category to Size/Color): collects a plain-language note
    // for any field that ends up unset so doPoshmarkAutoPublish can add it to the end-of-run
    // summary, same as a guessed Category. Never invents a Size value -- an actual wrong physical
    // size (unlike a slightly-off category) can lead to a real buyer complaint/return, so a
    // missing Size is reported and left for the organizer, not guessed.
    // (fieldNotes itself is declared earlier, right after Title/Description, so the Price check
    // above this function can push to the same array -- not redeclared here.)
    if (!categoryCommitted) {
      console.warn('[FAS Poshmark] Category never committed -- skipping Size/Color since Poshmark locks them behind a chosen category. Fill these in yourself.');
      fieldNotes.push('Category could not be set -- Size/Color were left blank too.');
    }
    // 2026-08-18: brand/size/color now exist on Item and flow through getExtensionItems ->
    // popup.js's queue map. tryFill's own undefined/null/'' guard still skips silently on
    // items where the organizer hasn't set a value. Brand is a plain autocomplete field, not gated
    // by category on Poshmark's form (UNVERIFIED against a live account, but not the field named in
    // Patrick's report) -- kept unconditional.
    if (item.brand) { tStep('Brand', 'Typing the brand and picking Poshmark\'s exact suggestion, or keeping it as a custom brand', { brand: String(item.brand).slice(0, 40) }); if (await tryFill('Brand', item.brand, (v) => fillAutocomplete('Brand', v))) tOk('Brand set'); }
    else tInfo('brand_skipped', 'No brand on this item; Brand left blank', {});
    if (categoryCommitted) {
      if (item.size) tStep('Size', 'Picking the size from the list Poshmark shows for this category', { size: String(item.size).slice(0, 30) });
      else tInfo('size_skipped', 'No size on this item; Size left blank (never guessed)', {});
      const sizeOk = await tryFill('Size', item.size, (v) => fillPoshmarkSize(v));
      if (item.size && !sizeOk) fieldNotes.push('Size "' + item.size + '" could not be set (UNVERIFIED selector) -- set it yourself.');
      else if (item.size) tOk('Size set');
      // BUG FIX 2026-08-22 (S-EXT-POSHMARK-COLOR-DOUBLE-LOG, Patrick-flagged): fillPoshmarkColor
      // already logs its own specific reason ("no matching swatch found") when a value like "Neon"
      // has no real Poshmark option -- routing it through tryFill's generic wrapper ALSO logged a
      // second, misleading "selector not found" for the exact same failure (the selector WAS
      // found; the VALUE just didn't match anything). Called directly instead, skipping tryFill's
      // own undefined/null/'' guard is replicated inline since it's no longer wrapped.
      if (item.color) {
        tStep('Color', 'Picking the matching color swatch', { color: String(item.color).slice(0, 30) });
        let colorOk = false;
        try { colorOk = await fillPoshmarkColor(item.color); } catch (e) { console.warn('[FAS Poshmark] Field "Color" -- error while filling, skipped:', e && e.message); }
        // FEATURE 2026-08-22 (S-EXT-POSHMARK-COLOR-FALLBACK, Patrick-directed: "guess and report"):
        // an exact swatch match failed -- try the closest real swatch (see
        // mapPoshmarkColorFallback's own comment) instead of leaving Color unset. Always reported
        // in the run summary below regardless of whether the fallback itself succeeds, so the
        // organizer always knows a substitution happened.
        let colorFallback = null;
        if (!colorOk) {
          colorFallback = mapPoshmarkColorFallback(item.color);
          if (norm(colorFallback) !== norm(item.color)) {
            try { colorOk = await fillPoshmarkColor(colorFallback); } catch (e) { console.warn('[FAS Poshmark] Field "Color" fallback -- error while filling, skipped:', e && e.message); }
          }
        }
        if (!colorOk) { fieldNotes.push('Color "' + item.color + '" has no matching Poshmark swatch and the fallback also failed -- set it yourself.'); tWarn('color_not_set', 'Color "' + item.color + '" has no matching swatch and the fallback failed', { color: String(item.color).slice(0, 30), fallback: colorFallback }); }
        else if (colorFallback) { fieldNotes.push('Color "' + item.color + '" had no exact match -- used closest swatch "' + colorFallback + '" instead. Double-check it.'); tWarn('color_fallback', 'Color "' + item.color + '" had no exact match; used "' + colorFallback + '"', { color: String(item.color).slice(0, 30), fallback: colorFallback }); }
        else tOk('Color set');
      }
    }
    const conditionLabel = (window.__FAS_COND__ && window.__FAS_COND__.platformValue('poshmark', item)) || mapPoshmarkCondition(item.condition);
    // Condition is not the field Patrick's report named as blocked, and this file has no prior
    // finding that it's category-gated -- kept unconditional. If it also turns out to be locked
    // behind Category on a live account, gate it the same way as Size/Color above.
    tStep('Condition', 'Choosing the condition that matches this item', { condition: conditionLabel || null });
    if (await tryFill('Condition', conditionLabel, (v) => fillSelectLike('Condition', v))) tOk('Condition set');
    await humanPause(400, 800);
    tStep('Photos', 'Uploading the item photos (Poshmark needs at least one before it will publish)', { count: (item.photoUrls || []).length });
    const photosOk = await injectPhotos(item.photoUrls);
    if (photosOk) tOk('Photos attached'); else tWarn('photos_not_attached', 'Photos may not have attached; check the form', { count: (item.photoUrls || []).length });
    // BUG FIX 2026-08-31 (Patrick live report, 3rd distinct Price-empty item after the polling fix
    // above in fillPoshmarkPrice() -- Saturn telescope tab, extension confirmed freshly reloaded so
    // NOT stale code): the polling fix made fillPoshmarkPrice() find the field and set it
    // successfully (no fieldNote was generated for this item -- priceOk read true at the time), yet
    // the field was later found empty. Live-tested three specific suspects directly on the stuck tab
    // -- Smart Sell modal close via el.__vue__.closeModal(), reopening/closing the Category dropdown,
    // and Brand field blur -- none reset Price, and Category itself committed correctly ("Men
    // Other"), which also rules out the Smart Sell modal having blocked Category's own interaction.
    // Root cause of what actually clears it is still UNCONFIRMED. Rather than keep guessing at which
    // later step (Size/Color/Condition/Photos) is responsible, this adds a final defensive re-check:
    // verify Price still holds its value right before returning, and if it was silently cleared,
    // re-fill it once more. This is NOT a fix for the underlying cause (still unknown) -- it's a
    // safety net for the observed symptom, and it pushes a fieldNote when it fires so the run summary
    // shows how often this is actually happening (useful signal for chasing the real cause later).
    // BUG FIX 2026-09-01 (S-EXT-POSHMARK-PRICE-EMPTY-ROUND-3, findasale-dev BUG MODE dispatch,
    // Poshmark-only, this file only): extracted into the shared ensurePoshmarkPriceHolds() helper
    // (defined above, right before fillListing) so the SAME re-check-and-refill safety net can also
    // run at the one additional point this dispatch found with no price guard at all: immediately
    // before doPoshmarkAutoPublish() clicks the "Next" button (see its own call site and comment).
    // Logic is unchanged from the prior inline version -- this is a pure extraction, not a behavior
    // change, at this call site.
    await ensurePoshmarkShippingAndQuantity(item, fieldNotes);
    tStep('Final price check', 'Making sure the price is still filled in after the photos finished processing');
    await ensurePoshmarkPriceHolds(item, fieldNotes, 'at end-of-fill (after photos)');
    tOk('Form filled', { notes: fieldNotes.length });
    return { photosOk, categoryCommitted, categoryConfident, fieldNotes };
  }

  async function run(item, index, total, autoPublish) {
    setPoshLabelNote(item); // 1.0.71: Poshmark label-cost heads-up for items over 5 lb
    if (looksLikeInterstitial()) {
      tProblem({ code: 'interstitial_start', title: 'Poshmark is asking for a security check', what: 'Poshmark showed a verification or security screen before the listing form.', why: 'FindA.Sale never tries to solve these checks; only you can.', next: 'Nothing was filled or published. Finish the check yourself, then reopen the extension to continue.' });
      overlayWarn('Poshmark is showing a verification/security screen. FindA.Sale never attempts to solve this -- please complete it yourself, then reopen the extension to continue.' + button('fas-posh-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    // BUG FIX 2026-08-19 (S-EXT-BATCH, P0): this used to gate on maybeShowAppLoginHint() ALONE,
    // which only checks fieldByLabel('Title') -- the STRONGER looksLikeSellForm() check (Title
    // AND Price) already existed in this file but was never actually called from run(), so
    // Poshmark was completely non-functional whenever Title alone false-matched something that
    // wasn't really the sell form. looksLikeSellForm() is now the real gate; maybeShowAppLoginHint
    // still runs first for its more specific "try the mobile app" messaging when Title truly isn't
    // found, falling back to a generic UNVERIFIED-selector warning otherwise. Selector accuracy
    // itself is still CODE-ONLY/UNTESTED (file header) -- this fixes the logic bug, not the DOM
    // selectors; live Chrome QA is still needed to confirm they match Poshmark's real DOM.
    // BUG FIX 2026-08-19 (S-EXT-BATCH-5, P0): was a single immediate looksLikeSellForm() check --
    // see waitForFormReady()'s comment (fas-mercari.js) for the live-confirmed SPA-hydration race
    // this same pattern is vulnerable to on every one of these 4 files.
    // 1.0.48: loop breaker. A tab that keeps reloading the same item (a form that never loads, a refused publish) used to refill it
    // over and over; counted where the form is actually opened (not at the earlier record/closet checks, which reload the tab as a normal part of a post); after 3 form opens for one item within 15 minutes the item is skipped and the queue moves on.
    try {
      const loopKey = 'fasPoshFillStarts';
      const nowMs = Date.now();
      let starts = [];
      try { starts = JSON.parse(sessionStorage.getItem(loopKey) || '[]'); } catch (e) { starts = []; }
      starts = (Array.isArray(starts) ? starts : []).filter((x) => x && typeof x.id === 'string' && nowMs - x.at < 15 * 60 * 1000);
      let navType = '';
      try { const nv = performance.getEntriesByType('navigation')[0]; navType = nv ? nv.type : ''; } catch (e) { /* diagnostics only */ }
      tInfo('form_open', 'Opening the form for this item (open #' + (starts.filter((x) => x.id === item.id).length + 1) + ', page load type: ' + (navType || 'unknown') + ')', { nav: navType, ref: String(document.referrer || '').replace(/\?.*$/, '').slice(0, 80), agesSec: starts.filter((x) => x.id === item.id).map((x) => Math.round((nowMs - x.at) / 1000)) });
      const seenCount = starts.filter((x) => x.id === item.id).length;
      if (seenCount >= 3) {
        sessionStorage.setItem(loopKey, JSON.stringify(starts.filter((x) => x.id !== item.id)));
        tProblem({ code: 'poshmark_fill_loop', title: 'Skipped: Poshmark kept reloading this item', what: 'This item was started 3 times in 15 minutes without finishing, so it was skipped instead of looping.', why: 'The form did not load or Poshmark kept refusing it. Check the item on Poshmark yourself.', next: 'The item was NOT marked listed and stays available for your other marketplaces. Moving on.', ctx: { nav: navType, agesSec: starts.filter((x) => x.id === item.id).map((x) => Math.round((nowMs - x.at) / 1000)) } });
        // 1.0.68: a skip by this guard used to leave the run stalled until reload. Advance with a logged reason (never marked listed, never held) and carry on.
        tInfo('fill_loop_skip', 'Skipped by the 3-tries guard: ' + String(item.title || '').slice(0, 60), { itemId: item.id });
        await fasPoshAdvance(item.id, 'fill_loop');
        if ((index + 1) < total) {
          overlay('<b>FindA.Sale</b><div style="margin-top:6px;color:#ffcf7a;font-size:12px">Skipped <b>' + escapeHtml(item.title) + '</b> after 3 tries in 15 minutes. Not marked listed. Moving to the next item...</div>');
          await humanPause(800, 1500);
          await navigateToPoshmarkCreateListing();
        } else {
          clearPoshNavRetryState();
          overlay('<b>FindA.Sale</b><div style="margin-top:6px;color:#ffcf7a;font-size:12px">Skipped <b>' + escapeHtml(item.title) + '</b> after 3 tries in 15 minutes. Not marked listed. That was the last item in the queue.</div>' + button('fas-posh-close', 'Close', false));
          closeBtnHandler();
        }
        return;
      }
    } catch (e) { /* the breaker must never block a normal listing */ }
    tStep('Opening the listing form', 'Waiting for Poshmark\'s create-listing page to finish loading so the fields can be filled');
    const formState = await waitForFormReady(8000);
    tInfo('form_state', 'Listing form wait finished: ' + formState, { formState: formState });
    if (formState === 'interstitial') {
      tProblem({ code: 'interstitial_form', title: 'Poshmark is asking for a security check', what: 'Poshmark showed a verification or security screen instead of the listing form.', why: 'FindA.Sale never tries to solve these checks; only you can.', next: 'Nothing was filled or published. Finish the check yourself, then reopen the extension to continue.' });
      overlayWarn('Poshmark is showing a verification/security screen. FindA.Sale never attempts to solve this -- please complete it yourself, then reopen the extension to continue.' + button('fas-posh-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    if (formState === 'timeout') {
      // BUG FIX 2026-08-29 (S-EXT-POSHMARK-BOUNCE-RETRY, Patrick-directed): before treating this as
      // a genuine dead end, check whether we're actually mid-bounce -- a recent, still-in-flight
      // navigateToPoshmarkCreateListing() attempt (marker written right before that call, read back
      // here after this fresh page load) is real evidence this is a transient bounce, not "we've
      // been sitting on some unrelated page with no active attempt in flight." See the marker
      // helpers' own comment above navigateToPoshmarkCreateListing for the full reasoning.
      const retryState = readPoshNavRetryState();
      const bounceInFlight = !!retryState && (Date.now() - retryState.ts) < POSH_NAV_BOUNCE_WINDOW_MS;
      if (bounceInFlight && retryState.attempt < POSH_NAV_MAX_RETRIES) {
        const nextAttempt = retryState.attempt + 1;
        const waitMs = POSH_NAV_RETRY_BACKOFF_MS[retryState.attempt] || POSH_NAV_RETRY_BACKOFF_MS[POSH_NAV_RETRY_BACKOFF_MS.length - 1];
        console.log('[FAS Poshmark] Bounced off create-listing back to "' + location.pathname + '" -- retry ' + nextAttempt + '/' + POSH_NAV_MAX_RETRIES + ' in ' + (waitMs / 1000) + 's...');
        tWarn('create_listing_bounce', 'Poshmark bounced back to another page; retrying ' + nextAttempt + '/' + POSH_NAV_MAX_RETRIES, { attempt: nextAttempt, max: POSH_NAV_MAX_RETRIES, waitMs: waitMs, path: location.pathname });
        overlayWarn('Poshmark bounced back to a different page mid-attempt -- retrying (' + nextAttempt + '/' + POSH_NAV_MAX_RETRIES + ') in ' + (waitMs / 1000) + 's...');
        await sleep(waitMs);
        console.log('[FAS Poshmark] Retry ' + nextAttempt + '/' + POSH_NAV_MAX_RETRIES + ' firing now -- navigating back to create-listing.');
        await navigateToPoshmarkCreateListing(nextAttempt);
        return;
      }
      if (retryState && retryState.attempt >= POSH_NAV_MAX_RETRIES) {
        // Honest signal, not papered over: every retry bounced too, so this is very likely a
        // persistent Poshmark-side block (a real session/freshness check, a rate limit, etc.), not a
        // one-off transient glitch -- a different approach will be needed if this keeps happening on
        // the next live test, not just another retry-count bump.
        console.warn('[FAS Poshmark] Gave up after ' + POSH_NAV_MAX_RETRIES + ' retries -- create-listing bounced back to "' + location.pathname + '" every single time. This looks persistent, not transient -- see this dispatch\'s handoff.');
      }
      clearPoshNavRetryState();
      clearPoshPublishAttemptState();
      tProblem({ code: 'form_not_found', title: 'The Poshmark listing form did not load', what: 'The create-listing form never appeared after several seconds, so nothing was filled in.', why: 'Poshmark may have sent the tab to another page, may need a recent login in its mobile app, or changed its page layout.', next: 'Nothing was published. Open Poshmark\'s Sell page yourself and reopen the extension. Details were sent automatically; nothing is needed from you.', ctx: { path: location.pathname, bounceRetries: retryState ? retryState.attempt : 0 } });
      if (maybeShowAppLoginHint()) return;
      overlayWarn('This doesn\'t look like a fillable Poshmark listing form yet (checked repeatedly for several seconds). If you\'re on the right page, this is an UNVERIFIED-selector miss -- please fill it in yourself.' + button('fas-posh-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    // Form confirmed loaded -- NOT clearing the bounce-retry marker here (see its own comment above
    // navigateToPoshmarkCreateListing): live evidence shows the bounce can happen a few seconds INTO
    // fillListing below, after this exact point, so the marker needs to stay live through the fill,
    // not just through the initial page-ready check.
    console.log('[FAS Poshmark] Form confirmed loaded -- proceeding to fill (bounce-retry marker kept live for the duration of this fill).');
    tOk('Listing form is ready');

    // 1.0.68: only a real fill attempt counts toward the 3-tries-in-15-minutes guard (a form that never loaded, e.g. a stray /feed page, does not).
    try {
      const lk = 'fasPoshFillStarts'; let st = [];
      try { st = JSON.parse(sessionStorage.getItem(lk) || '[]'); } catch (e) { st = []; }
      st = (Array.isArray(st) ? st : []).filter((x) => x && typeof x.id === 'string' && Date.now() - x.at < 15 * 60 * 1000);
      st.push({ id: item.id, at: Date.now() });
      sessionStorage.setItem(lk, JSON.stringify(st.slice(-20)));
    } catch (e) { /* never block a listing */ }    const fillResult = await fillListing(item);
    const photosOk = fillResult.photosOk;
    // Re-check for an interstitial that may have appeared mid-fill (e.g. triggered by the photo
    // upload) before showing the "you're ready to review" state.
    if (looksLikeInterstitial()) {
      tProblem({ code: 'interstitial_midfill', title: 'Poshmark is asking for a security check', what: 'A verification or security screen appeared partway through filling the listing.', why: 'FindA.Sale never tries to solve these checks; only you can.', next: 'The listing was not published. Finish the check yourself and complete this listing by hand.' });
      overlayWarn('Poshmark is showing a verification/security screen partway through filling this listing. Please complete it yourself, then finish this listing manually -- nothing further was auto-filled.' + button('fas-posh-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    // BUG FIX 2026-08-22 (S-EXT-POSHMARK-RUN-SUMMARY, Patrick-directed, reverses the prior
    // round's gate): a guessed category no longer blocks auto-publish -- Patrick: "this has to be
    // automated not oh always default to asking the user... if you have those kinds of issues they
    // should be given a default to get them published, reported at the end of the run and should
    // not be a reason to stop the extension continuing forward." doPoshmarkAutoPublish now records
    // a run note instead of refusing to publish; see its own header comment.
    if (autoPublish) { await doPoshmarkAutoPublish(item, index, total, fillResult); return; }
    tEnd('Form filled; waiting for you to review and click List this item (auto-publish is off)', { notes: (fillResult.fieldNotes || []).length });
    showReviewOverlay(item, index, total, photosOk, fillResult.fieldNotes);
  }

  // 1.0.68: the auto queue hands its pending item to whatever Poshmark tab is open (feed, closet, a listing). Waiting for the listing form on such a page
  // always ended in form_not_found. If an item is pending and this tab is not on the create-listing page, open it once (same URL the extension's own start uses).
  function poshShouldAutoNavToCreate(pathname, guard, itemId, now, retryState) {
    const p = String(pathname || '');
    if (/^\/create-listing(\/|$)/.test(p)) return false;
    if (/^\/(edit-listing|login|signup|sign-up|auth|oauth|verify|captcha)(\/|$)/.test(p)) return false;
    if (guard && guard.id === itemId && now - guard.at < 3 * 60 * 1000) return false; // already tried once for this item; fall back to the bounce-retry logic
    if (retryState && now - retryState.ts < POSH_NAV_BOUNCE_WINDOW_MS) return false; // a bounce retry is already in flight
    return true;
  }

  async function start() {
    await sleep(600); // let the page settle before reading the DOM
    // 1.0.83: the post flow never fills a queued item on an edit-listing page (that is ANOTHER listing's form). background.js refuses the
    // item to such tabs since 1.0.57; this is the local backstop so a new item's title/price can never be typed into an existing listing.
    if (/^\/edit-listing\//.test(location.pathname)) return;
    let queued;
    try { queued = await chrome.runtime.sendMessage({ type: 'getPoshmarkQueueItem' }); } catch (e) { return; }
    if (!queued || !queued.ok || !queued.item) { clearPoshNavRetryState(); clearPoshPublishAttemptState(); clearPoshFlagHoldState(); return; } // nothing queued -- stay silent, also clean up any stale bounce-retry/publish-attempt markers
    tBegin(queued);
    // 1.0.71: an item this tab held behind a Poshmark flag is settled from the closet first (published by the organizer, or skipped).
    const flagHold = readPoshFlagHoldState(queued.item.id);
    if (flagHold && await poshResolveFlagHoldAfterReload(queued, flagHold)) return;
    try {
      const gk = 'fasPoshAutoNav'; let g = null;
      try { g = JSON.parse(sessionStorage.getItem(gk) || 'null'); } catch (e) { g = null; }
      // 1.0.87: a tab that just clicked List this item lands on the closet; settle that click first instead of reopening the form (reopening it made the check ambiguous).
      const recentClick = readPoshPublishAttemptState();
      const justClicked = !!(recentClick && recentClick.itemId === queued.item.id && (Date.now() - recentClick.ts) < POSH_PUBLISH_ATTEMPT_WINDOW_MS);
      if (!justClicked && poshShouldAutoNavToCreate(location.pathname, g, queued.item.id, Date.now(), readPoshNavRetryState()) && !looksLikeInterstitial()) {
        try { sessionStorage.setItem(gk, JSON.stringify({ id: queued.item.id, at: Date.now() })); } catch (e) { /* guard is best-effort */ }
        writePoshNavRetryState({ ts: Date.now(), attempt: 0 });
        tInfo('auto_nav_create_listing', 'Opening the create-listing page first (this tab was on "' + location.pathname + '")', { path: location.pathname, itemId: queued.item.id });
        tEnd('Opening the Poshmark create-listing page; the item is filled once it loads', {});
        location.href = POST_URL_HINT;
        return;
      }
    } catch (e) { /* never block a normal listing */ }
    tStep('Starting this item', 'Checking the Poshmark rules and your records before touching the form', { autoPublish: queued.autoPublish !== false, hasPhotos: !!(queued.item.photoUrls && queued.item.photoUrls.length), hasPrice: queued.item.price != null });

    // SAFETY 2026-09-03 (S-EXT-POSHMARK-PROHIBITED-GATE, parity with fas-craigslist.js's call site
    // for craigslistRestrictionReason): checked as early as possible -- right after we know an item
    // is actually queued (queued.item confirmed present above), and BEFORE the publish-attempt/
    // duplicate-listing checks below and before ANY DOM interaction (no field filling, no
    // clicking). If either Poshmark prohibited-items rule matches, skip this item without ever
    // touching the form: advance the queue WITHOUT calling markListed (same "stays available for
    // other marketplaces" behavior as the already-listed skip path further below, which also omits
    // markListed), then continue to the next item.
    // 1.0.39: Poshmark's guidelines prohibit pickup/meetups in place of shipping, so a pickup-only item is never filled. Guards a stale queue.
    if (queued.item.localPickupOnly === true) {
      // 1.0.90: same advance as the prohibited-item skip below, so the run never stalls on a pickup-only item.
      tWarn('pickup_only_skip', 'Skipped: marked local pickup only (Poshmark does not allow pickup in place of shipping)', {});
      tEnd('Skipped: local pickup only', {});
      const pickMore = (queued.index + 1) < queued.total;
      await fasPoshAdvance(queued.item.id, 'pickup_only');
      clearPoshNavRetryState();
      clearPoshPublishAttemptState();
      const pickMsg = '<b>FindA.Sale</b><div style="margin-top:6px;color:#ffcf7a;font-size:12px">Skipped <b>' + escapeHtml(queued.item.title) + '</b> -- marked local pickup only, and Poshmark does not allow pickup in place of shipping. Nothing was filled.</div>';
      if (pickMore && queued.autoPublish !== false) {
        overlay(pickMsg + '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Auto-publish is on -- moving to the next item...</div>');
        await humanPause(3000, 4000);
        await navigateToPoshmarkCreateListing();
        return;
      }
      overlay(pickMsg + (pickMore ? button('fas-posh-next', 'Next item &#9654;', true) : '') + button('fas-posh-close', 'Close', false));
      const pickNext = document.getElementById('fas-posh-next');
      if (pickNext) pickNext.onclick = async () => { pickNext.disabled = true; await navigateToPoshmarkCreateListing(); };
      closeBtnHandler();
      return;
    }
    const poshRestrictionReason = poshmarkRestrictionReason(queued.item.category, queued.item.title);
    if (poshRestrictionReason) {
      console.warn('[FAS Poshmark] skipping listing (Prohibited Items policy):', queued.item.id, queued.item.title, poshRestrictionReason);
      tWarn('prohibited_item_skip', 'Skipped: ' + poshRestrictionReason, { category: queued.item.category || '', reason: poshRestrictionReason });
      tProblem({ code: 'prohibited_item_skip', title: 'Skipped: Poshmark does not allow this item', what: 'This item matches a Poshmark prohibited-items rule, so it was not filled in or published.', why: poshRestrictionReason, next: (queued.index + 1) < queued.total && queued.autoPublish !== false ? 'The item stays available for your other marketplaces. Moving on to the next item in a few seconds.' : 'The item stays available for your other marketplaces.', ctx: { category: queued.item.category || '' } });
      tEnd('Skipped: prohibited on Poshmark', {});
      const more = (queued.index + 1) < queued.total;
      await fasPoshAdvance(queued.item.id);
      clearPoshNavRetryState();
      clearPoshPublishAttemptState();
      if (more && queued.autoPublish !== false) {
        overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Skipped <b>' + escapeHtml(queued.item.title || 'this item') + '</b> -- ' + escapeHtml(poshRestrictionReason) + '</div>' +
          '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Auto-publish is on -- moving to the next item...</div>');
        await humanPause(4000, 5000);
        await navigateToPoshmarkCreateListing();
        return;
      }
      overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Skipped <b>' + escapeHtml(queued.item.title || 'this item') + '</b> -- ' + escapeHtml(poshRestrictionReason) + '</div>' +
        (more ? button('fas-posh-next', 'Next item &#9654;', true) : '') +
        button('fas-posh-close', 'Close', false));
      const next = document.getElementById('fas-posh-next');
      if (next) next.onclick = async () => { await navigateToPoshmarkCreateListing(); };
      closeBtnHandler();
      return;
    }

    // BUG FIX 2026-08-29 (S-EXT-POSHMARK-DUPLICATE-PUBLISH-CLICK, Patrick live-photographic-proof
    // of a real 4x duplicate listing AFTER the round-13 CAS fix already shipped): checked BEFORE the
    // existing checkItemListedStatus() network check below, not instead of it -- this is a same-tab,
    // no-network-round-trip guard against the exact race checkItemListedStatus's backend dependency
    // cannot close (see writePoshPublishAttemptState's definition above for the full incident and
    // why this check has to be local). If this tab clicked "List this item" for this exact item id
    // within the last POSH_PUBLISH_ATTEMPT_WINDOW_MS, refuse to click it again -- hand off to the
    // organizer instead of silently risking another real duplicate Poshmark listing.
    const publishAttempt = readPoshPublishAttemptState();
    if (publishAttempt && publishAttempt.itemId === queued.item.id && (Date.now() - publishAttempt.ts) < POSH_PUBLISH_ATTEMPT_WINDOW_MS) {
      console.log('[FAS Poshmark] This tab already clicked "List this item" for "' + queued.item.title + '" (itemId=' + queued.item.id + ') ' + Math.round((Date.now() - publishAttempt.ts) / 1000) + 's ago -- checking the real outcome before deciding whether to stop or continue.');
      // BUG FIX 2026-08-29 (S-EXT-POSHMARK-GUARD-VERIFY-AND-ADVANCE, Patrick live report: "poshmark
      // didn't go past the closet again"): the guard above (S-EXT-POSHMARK-DUPLICATE-PUBLISH-CLICK)
      // correctly stopped a real duplicate-listing bug, but its response to detecting a recent
      // same-item attempt was to UNCONDITIONALLY fall back to manual review -- even when the earlier
      // click actually succeeded -- which stalls the entire auto-publish run on exactly the event
      // (a page reload mid-publish) this guard exists to handle, defeating the point of unattended
      // auto-publish. Before deciding, reuse this file's own existing waitForFormReady() poll (the
      // SAME signal that gates run()'s initial fill, and the same looksLikeSellForm() check
      // waitForPoshmarkPublishConfirmation already uses to confirm a normal publish) to find out
      // what is actually on screen right now, instead of guessing from the marker alone:
      //   'ready'       -- the sell form IS showing again (a fresh, unfilled create-listing form) --
      //                    genuinely ambiguous, the earlier click may never have gone through at
      //                    all. Stays on the safe, conservative manual-review path (unchanged
      //                    behavior from before this fix).
      //   'timeout'     -- the sell form never (re)appeared within the poll window -- we're on some
      //                    other page (closet, listing detail, a generic post-publish redirect),
      //                    which is exactly what a genuine successful publish looks like from this
      //                    tab's perspective (Poshmark hard-navigates away from create-listing on
      //                    success). Treated as published; the run continues.
      //   'interstitial' -- a real CAPTCHA/verification screen -- same hard-stop posture as
      //                    everywhere else in this file, never guessed past.
      tWarn('publish_attempt_marker', 'This tab already clicked List this item for this item moments ago; checking what happened before doing anything', { ageSec: Math.round((Date.now() - publishAttempt.ts) / 1000) });
      tStep('Checking the earlier publish click', 'The page reloaded right after List this item was clicked; checking whether it went through before touching anything');
      let outcomeState = await waitForFormReady(5000);
      tInfo('publish_attempt_outcome', 'Earlier-click check: ' + outcomeState, { outcomeState: outcomeState });
      // 1.0.87: a fresh form alone does not mean the click failed; a live exact-title listing in the closet settles it as published.
      // 1.0.90: and the form NOT coming back does not mean it succeeded either (an error page, a login wall, or the organizer
      // opening the closet all look like that). Published is recorded only with closet evidence: a live exact-title listing.
      let closetConfirmed = false;
      if (outcomeState === 'ready' || outcomeState === 'timeout') {
        const formBack = outcomeState === 'ready';
        for (let attempt = 0; attempt < 3 && !closetConfirmed; attempt++) {
          if (attempt) await sleep(4000);
          let r = null;
          try { r = await fasPoshClosetDupCheck(queued.item); } catch (e) { r = null; }
          if (r && r.state === 'dup') { tInfo('publish_attempt_closet_found', 'The earlier click is live in your closet', { attempt: attempt }); closetConfirmed = true; }
        }
        if (closetConfirmed) outcomeState = 'timeout';
        else if (!formBack) {
          tWarn('publish_attempt_no_closet_evidence', 'The sell form did not come back, but no live listing with this exact title was found in your closet; not recording it as published', {});
          outcomeState = 'ready';
        }
      }
      if (outcomeState === 'interstitial') {
        tProblem({ code: 'interstitial_after_reload', title: 'Poshmark is asking for a security check', what: 'A verification screen is showing after the page reloaded.', why: 'FindA.Sale never tries to solve these checks; only you can.', next: 'Finish the check yourself, then reopen the extension to continue.' });
        overlayWarn('Poshmark is showing a verification/security screen. FindA.Sale never attempts to solve this -- please complete it yourself, then reopen the extension to continue.' + button('fas-posh-close', 'Close', false));
        closeBtnHandler();
        return;
      }
      if (outcomeState === 'timeout' && closetConfirmed) {
        // Sell form did not reappear -- treat exactly like doPoshmarkAutoPublish's own normal
        // success path: clear both markers, report the publish, and advance the CAS-protected queue
        // index (safe even if background.js's reliability net already advanced it independently --
        // see advancePoshmarkQueue's own compare-and-swap), then continue the run forward instead of
        // stalling on manual review.
        console.log('[FAS Poshmark] The earlier "List this item" click is live in the closet (exact title) -- recording it as published and continuing the queue.');
        tOk('A live listing with this exact title is in your closet, so the earlier click is recorded as published');
        clearPoshPublishAttemptState();
        clearPoshNavRetryState();
        await fasPoshMarkListed(queued.item.id, await fasPoshCaptureFromCloset(queued.item, await fasListingRef('POSHMARK', 1500)));
        await fasPoshAdvance(queued.item.id);
        tEnd('Published (confirmed after a page reload)', {});
        const more = (queued.index + 1) < queued.total;
        if (more && queued.autoPublish !== false) {
          overlay('<b>FindA.Sale</b><div style="margin-top:6px">Confirmed <b>' + escapeHtml(queued.item.title) + '</b> published (this tab reloaded right after clicking List this item, and the listing is live in your closet).</div>' +
            '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Auto-publish is on -- moving to the next item...</div>');
          await humanPause(600, 1200);
          await navigateToPoshmarkCreateListing();
          return;
        }
        overlay('<b>FindA.Sale</b><div style="margin-top:6px">Confirmed <b>' + escapeHtml(queued.item.title) + '</b> published (this tab reloaded right after clicking List this item, and the listing is live in your closet).</div>' +
          (more ? button('fas-posh-next', 'Next item &#9654;', true) : button('fas-posh-close', 'Close', false)));
        const next = document.getElementById('fas-posh-next');
        if (next) next.onclick = async () => { await navigateToPoshmarkCreateListing(); };
        closeBtnHandler();
        return;
      }
      // outcomeState === 'ready': the sell form is showing again -- genuinely ambiguous, can't
      // confirm the earlier click went through. Stays on the safe, conservative manual-review path
      // (unchanged behavior from before this fix).
      tProblem({ code: 'publish_click_ambiguous', title: 'Not sure the earlier publish went through', what: 'List this item was clicked moments ago, but the page reloaded and a fresh empty form is showing, so FindA.Sale cannot tell whether it was published.', why: 'Posting again could create a duplicate listing.', next: 'Nothing was filled or published. Check your Poshmark closet, then use the button on the corner panel to continue the queue.' });
      overlayWarn('FindA.Sale already clicked <b>List this item</b> for <b>' + escapeHtml(queued.item.title) + '</b> moments ago on this tab, but this page reloaded before that could be confirmed, and a fresh listing form is showing again -- so it\'s not clear whether that click actually went through. To avoid creating a duplicate listing, please check your Poshmark closet for this item first -- if it\'s already there, click below to continue the queue; if not, list it manually then click below.' +
        button('fas-posh-dupe-ack', 'Got it -- continue queue', true) +
        button('fas-posh-close', 'Close', false));
      const dupeAck = document.getElementById('fas-posh-dupe-ack');
      if (dupeAck) dupeAck.onclick = async () => {
        clearPoshPublishAttemptState();
        clearPoshNavRetryState();
        await fasPoshMarkListed(queued.item.id, await fasPoshCaptureFromCloset(queued.item, await fasListingRef('POSHMARK', 0)));
        await fasPoshAdvance(queued.item.id);
        location.reload();
      };
      closeBtnHandler();
      return;
    }
    // FEATURE 2026-08-22 (S-EXT-DUPLICATE-LISTING-GUARD, Patrick live-confirmed incident): a
    // resumed queue entry (via popup.js's "reopen that tab" banner, or any tab reload while a
    // queue is still pending) used to unconditionally re-fill and re-publish, with zero check for
    // whether the item might already be listed -- e.g. because the organizer finished it manually
    // outside this overlay's own "I posted -- done" button. That produced a real, confirmed
    // duplicate live Poshmark listing this session. Best-effort freshness check against the same
    // authenticated data the popup's own LISTED badge uses (background.js's checkItemListedStatus,
    // reusing GET /extension/items -- no new backend endpoint). If the check itself fails (offline,
    // backend hiccup), fall through to the normal flow rather than blocking the whole run on a
    // check that reduces, but was never the sole guarantee against, this risk.
    try {
      tStep('Checking FindA.Sale records', 'Making sure this item is not already marked as listed on Poshmark');
      const statusRes = await chrome.runtime.sendMessage({ type: 'checkItemListedStatus', itemId: queued.item.id, platform: 'POSHMARK' });
      tInfo('listed_status_check', 'FindA.Sale record check finished', { ok: !!(statusRes && statusRes.ok), found: !!(statusRes && statusRes.found), listed: !!(statusRes && statusRes.listed), error: (statusRes && statusRes.error) || null });
      if (!(statusRes && statusRes.ok)) tWarn('listed_check_failed', 'Could not read FindA.Sale\'s record of this item; continuing (the closet check below is the safety net)', { error: (statusRes && statusRes.error) || 'no_response' });
      if (statusRes && statusRes.ok && statusRes.listed) {
        tProblem({ code: 'already_listed_record', title: 'Already listed on Poshmark', what: 'FindA.Sale\'s records say this item is already listed on Poshmark, so it was not filled in or published again.', why: 'This avoids creating a duplicate listing.', next: (queued.index + 1) < queued.total && queued.autoPublish !== false ? 'Nothing was published. Moving on to the next item in a few seconds.' : 'Nothing was published.' });
        tEnd('Skipped: already listed per FindA.Sale records', {});
        const more = (queued.index + 1) < queued.total;
        await fasPoshAdvance(queued.item.id);
        // BUG FIX 2026-08-28 (S-EXT-POSHMARK-AUTOPUBLISH-STALL, same root cause as
        // doPoshmarkAutoPublish's fix below): auto-publish must never wait on a manual click to
        // continue past a skipped (already-listed) item either -- auto-navigate straight to the
        // next queued item when one remains and autoPublish is on.
        if (more && queued.autoPublish !== false) {
          overlay('<b>FindA.Sale</b><div style="margin-top:6px">Skipped <b>' + escapeHtml(queued.item.title) + '</b> -- this already shows as listed on Poshmark, so it was not filled or published again (avoiding a duplicate listing).</div>' +
            '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Auto-publish is on -- moving to the next item...</div>');
          await humanPause(4000, 5000);
          await navigateToPoshmarkCreateListing();
          return;
        }
        overlay('<b>FindA.Sale</b><div style="margin-top:6px">Skipped <b>' + escapeHtml(queued.item.title) + '</b> -- this already shows as listed on Poshmark, so it was not filled or published again (avoiding a duplicate listing).</div>' +
          (more ? button('fas-posh-next', 'Next item &#9654;', true) : '') +
          button('fas-posh-close', 'Close', false));
        const next = document.getElementById('fas-posh-next');
        if (next) next.onclick = () => { location.href = POST_URL_HINT; };
        closeBtnHandler();
        return;
      }
    } catch (e) { tWarn('listed_check_failed', 'FindA.Sale record check errored; continuing (the closet check below is the safety net)', { error: String((e && e.message) || e).slice(0, 120) }); /* best-effort -- fall through to normal fill/publish flow */ }
    // CLOSET-TITLE DUPLICATE GUARD, first pass (2026-10-16): ask Poshmark itself before filling anything.
    tStep('Checking your Poshmark closet', 'Looking for a live listing with this exact title so the same item is never posted twice');
    const dupFirst = await fasPoshClosetDupCheck(queued.item);
    poshMarkClosetClear(queued.item.id, dupFirst.state === 'clear');
    if (dupFirst.state === 'dup') { await poshSkipAsDuplicate(queued.item, queued.index, queued.total, queued.autoPublish !== false, dupFirst, 'before filling the form'); return; }
    if (dupFirst.state === 'failed') tWarn('closet_check_failed', 'Could not check your closet for duplicates (' + dupFirst.reason + '); continuing without it. A second check runs right before publishing.', { stage: 'before filling the form', reason: dupFirst.reason });
    else tOk('No live copy of this title in your closet');
    try {
      await run(queued.item, queued.index, queued.total, queued.autoPublish !== false);
    } catch (e) {
      tProblem({ code: 'run_exception', title: 'Something went wrong filling this listing', what: 'An unexpected error stopped the listing partway.', why: String((e && e.message) || 'unknown error').slice(0, 160), next: 'Nothing was published by the extension. Complete this listing yourself, or reopen the extension to try again. Details were sent automatically; nothing is needed from you.', ctx: { error: String((e && e.stack || e && e.message) || e).slice(0, 300) } });
      overlayWarn('Something went wrong filling this listing (' + escapeHtml((e && e.message) || 'unknown error') + '). Nothing was published -- complete this listing yourself, or reopen the extension to try again.' + button('fas-posh-close', 'Close', false));
      closeBtnHandler();
    }
  }

  // ---- Cross-platform auto-remove-on-sale-elsewhere (S-EXT-CROSS-PLATFORM-AUTOREMOVE, 2026-08-22)
  // Patrick, explicit directive: "it must be built for all of them, that's part of the extension."
  // This file already runs on every poshmark.com page (manifest matches poshmark.com/*), so the
  // removal flow lives here as a second entry point rather than a new content-script file --
  // gated below on whether a Poshmark removal queue item is actually pending, so it never
  // interferes with the normal create-listing flow above.
  //
  // CODE-ONLY / UNVERIFIED (same honest disclosure as this file's own original header): no sold
  // item has existed on this organizer's test Poshmark closet yet, so the closet-card and
  // listing-detail delete-menu selectors below have NOT been confirmed against a real sold
  // listing. Built defensively (single-confident-title-match only, same discipline as
  // fas-remove.js's Facebook removal flow -- zero or ambiguous matches are skipped and reported,
  // never guessed) so a wrong guess fails safe instead of touching the wrong listing.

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
  function poshRemNorm(s) { return fasFoldTitle(s); }

  // BUG FIX 2026-09-04 (S-EXT-POSHMARK-OWN-CLOSET-RESOLUTION): the old version took the FIRST
  // a[href*="/closet/"] in document order. Live DOM evidence: several /closet/ links can be
  // present on one page (the "My Closet" dropdown link, a horizontal-nav listing-count link, and
  // a "/closet/<user>/about-me" link), so "first in document order" was not a stable identifier.
  // Live-confirmed the reliable one is the link whose own text is exactly "My Closet"
  // (class "dropdown__link"). Falls back to any /closet/<username> link with no extra path
  // segment. The resolved URL is cached in chrome.storage so later pages that happen not to
  // render the dropdown can still continue the flow.
  function findPoshmarkClosetLink() {
    const links = qa('a[href*="/closet/"]');
    const byLabel = links.find((a) => poshRemNorm(a.textContent) === 'my closet');
    const isBareCloset = (a) => {
      const path = (a.getAttribute('href') || '').split('?')[0].replace(/\/+$/, '');
      return /^\/closet\/[^/]+$/.test(path);
    };
    const chosen = byLabel || links.find(isBareCloset) || null;
    if (!chosen) return null;
    const href = chosen.href;
    try { chrome.storage.local.set({ fasPoshClosetUrl: href }); } catch (e) {}
    return href;
  }

  // Same resolution, but falls back to the cached value from a previous page when this page
  // renders no closet link at all (e.g. some edit-listing layouts).
  async function resolvePoshmarkClosetUrl() {
    const live = findPoshmarkClosetLink();
    if (live) return live;
    try {
      const { fasPoshClosetUrl = null } = await chrome.storage.local.get(['fasPoshClosetUrl']);
      if (fasPoshClosetUrl) return fasPoshClosetUrl;
    } catch (e) {}
    return null;
  }

  // ---- Title matching (REWRITTEN 2026-09-23, cross-platform removal title-guard fix) ------------
  // LIVE DOM (Patrick's logged-in closet, 2026-09-23): each closet listing renders two anchors to the
  // same /listing/...-<24hex id> -- a covershot and a meta-link whose innerText is
  // "<title>\n$90\nOS"; the clean title lives in `.tile-grid-redesign__title` (its innerText is
  // clean, its textContent is whitespace-padded). The closet renders only 48 of 105 listings, while
  // `/closet/<user>?query=<words>` finds the rest. FindA.Sale's Item.title for the reference repro
  // is 80 chars ("Martha Living 7.5 ft Pre-Lit Sparkling Pine Christmas Tree, 600 LED Warm White L")
  // but Poshmark shows it as 78 chars with the dangling " L" dropped.
  //
  // The OLD matcher accepted any >=8-char prefix or containment of the queued title, which (a) could
  // never match the Martha case (card text carried a "$90 OS" tail) and (b) was unsafely loose. A
  // card title now matches the queued title ONLY when, after identical folding on both sides:
  //   1. it equals the queued title, or equals truncatePoshmarkTitle(queued) (the exact transform
  //      applied when the listing was posted), or either of those with poshmarkCartTitle applied; or
  //   2. the queued title is >= 75 chars (i.e. at the platform limit), the card title is >= 60
  //      chars, and the card title is the queued title minus exactly ONE trailing token at a word
  //      boundary (Poshmark's own dangling-fragment trim).
  // And the caller still requires exactly one distinct listing id.
  function poshRemStripTrailingEllipsis(s) { return String(s || '').replace(/\s*\.{3,}\s*$/, '').trim(); }

  // Card text -> bare title: fold, drop a "$price [size ...]" tail (meta-link text), then a trailing
  // "..."/U+2026 display ellipsis. A title that itself contains "$" is cut short here and so can
  // never match -- that fails closed.
  function poshRemCleanCardText(s) {
    let t = poshRemNorm(s);
    t = t.replace(/\s*\$\s?\d[\d,]*(?:\.\d{1,2})?(?:\s[\s\S]*)?$/, '').trim();
    return poshRemStripTrailingEllipsis(t);
  }

  function poshRemTitleMatches(candidateText, queuedTitle) {
    const c = poshRemCleanCardText(candidateText);
    if (!c) return false;
    const targets = [];
    // 2026-10-29: also the "Cart" title actually sent to Poshmark (poshmarkCartTitle), full and trimmed, so a listing posted
    // either way is recognised by the removal, sold and duplicate-guard checks.
    [queuedTitle, truncatePoshmarkTitle(queuedTitle), poshmarkCartTitle(queuedTitle), poshmarkListingTitle(queuedTitle)].forEach((q) => {
      const t = poshRemStripTrailingEllipsis(poshRemNorm(q));
      if (t && targets.indexOf(t) === -1) targets.push(t);
    });
    for (const q of targets) {
      if (c === q) return true;
      if (q.length >= 75 && c.length >= 60 && q.length > c.length && q.indexOf(c) === 0) {
        // Remainder must be: optional , ; : then whitespace (a word boundary), then exactly ONE
        // whitespace-free token -- e.g. " l" or ", l". Anything longer is not a platform trim.
        if (/^[,;:]?\s+\S+$/.test(q.slice(c.length))) return true;
      }
    }
    return false;
  }

  // Groups every candidate title text on the page by 24-hex listing id. Sources, cleanest first:
  // the `.tile-grid-redesign__title` span's innerText, card img alt, the meta-link's first
  // innerText line, and its folded textContent (price/size tail stripped). Covershot anchor TEXT is
  // skipped (it is a view-count badge) but its img alt is used.
  function poshRemCollectClosetCards() {
    const byId = new Map();
    const entryFor = (id, href) => {
      if (!byId.has(id)) byId.set(id, { id, href, texts: [] });
      return byId.get(id);
    };
    const pushText = (entry, raw) => { const s = String(raw == null ? '' : raw); if (s.trim()) entry.texts.push(s); };
    qa('a[href*="/listing/"]').forEach((a) => {
      const id = extractPoshmarkListingId(a.getAttribute('href') || a.href || '');
      if (!id) return;
      const entry = entryFor(id, a.href);
      a.querySelectorAll('.tile-grid-redesign__title').forEach((el) => pushText(entry, el.innerText || el.textContent));
      a.querySelectorAll('img[alt]').forEach((img) => pushText(entry, img.getAttribute('alt')));
      if (/covershot/i.test(a.className)) return;
      const inner = typeof a.innerText === 'string' ? a.innerText : '';
      if (inner.trim()) pushText(entry, inner.trim().split('\n')[0]);
      pushText(entry, a.textContent);
    });
    // A title span outside any listing anchor: attribute it only to a card ancestor (<= 5 levels
    // up) whose listing anchors all carry ONE id -- never to a container spanning several listings.
    qa('.tile-grid-redesign__title').forEach((el) => {
      if (el.closest('a[href*="/listing/"]')) return;
      let node = el.parentElement;
      for (let i = 0; i < 5 && node; i++, node = node.parentElement) {
        const ids = new Set(Array.from(node.querySelectorAll('a[href*="/listing/"]'))
          .map((x) => extractPoshmarkListingId(x.getAttribute('href') || x.href || '')).filter(Boolean));
        if (ids.size === 1) {
          const id = ids.values().next().value;
          const a = node.querySelector('a[href*="/listing/"]');
          pushText(entryFor(id, a ? a.href : ''), el.innerText || el.textContent);
          break;
        }
        if (ids.size > 1) break;
      }
    });
    return byId;
  }

  // Returns { id, href } for exactly one distinct listing id whose card title matches (rules above),
  // else null (zero or ambiguous -- logged). Navigates straight to the edit page by id afterwards;
  // Poshmark resolves /edit-listing/<id> by id and ignores the slug (live-confirmed 2026-09-04).
  // S-EXT-LISTING-GONE (2026-09-29): how many closet cards matched the last lookup (-1 = not
  // evaluated). Lets the skip report below distinguish ZERO matches (listing not in the closet at
  // all -- the backend auto-resolves it as gone after 3 consecutive confirmations) from an
  // ambiguous multi-match (must stay a manual/skip case, never treated as gone).
  let poshRemLastMatchCount = -1;
  function findPoshmarkClosetMatchByTitle(title) {
    poshRemLastMatchCount = -1;
    if (!poshRemNorm(title)) return null;
    const matches = [];
    poshRemCollectClosetCards().forEach((entry) => {
      if (entry.texts.some((t) => poshRemTitleMatches(t, title))) matches.push(entry);
    });
    poshRemLastMatchCount = matches.length;
    if (matches.length !== 1) {
      console.log('[FAS Poshmark] removal: ' + matches.length + ' closet listing(s) matched "' + title + '"' + (matches.length > 1 ? ' -- ambiguous, refusing.' : '.'));
      return null;
    }
    return matches[0];
  }

  // Short closet-search query (2026-09-23): the old retry searched the FULL 80-char title, which
  // Poshmark's search does not reliably match. Uses the first ~5 significant words, cut at a word
  // boundary to <= 40 chars; `maxWords` lets the caller widen the search on a second pass. The
  // exact/one-token-trim rules above keep the result safe however broad the query is.
  const POSH_REM_SEARCH_STOPWORDS = ['a', 'an', 'the', 'and', 'of', 'for', 'with', 'in', 'on', '&'];
  function poshRemSearchQuery(title, maxWords) {
    // 2026-10-29: when the Poshmark title says "Cart" for "Cartridge", leave that word out so the search finds the listing
    // whichever of the two titles it was posted with.
    const cartSwapped = poshmarkCartTitle(title) !== String(title == null ? '' : title);
    const words = String(title || '').split(/\s+/)
      .map((w) => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ''))
      .filter((w) => w && POSH_REM_SEARCH_STOPWORDS.indexOf(w.toLowerCase()) === -1)
      .filter((w) => !cartSwapped || !/^cart(?:ridge)?s?$/i.test(w));
    let q = '';
    let n = 0;
    for (const w of words) {
      if (n >= (maxWords || 5)) break;
      const next = q ? q + ' ' + w : w;
      if (next.length > 40) break;
      q = next;
      n++;
    }
    return q || String(title || '').slice(0, 40).trim();
  }

  // ---- CLOSET-TITLE DUPLICATE GUARD (2026-10-16) -------------------------------------------------------------------------------
  // Root cause being closed: the only duplicate guard depended on a backend record (checkItemListedStatus) and failed OPEN, so a
  // missing mark-listed or a REMOVE/REMOVED job row let the same item be published again (14 extra live duplicates were found in
  // closet artifactm). This guard asks Poshmark itself: fetch the seller's live closet (same-origin, using the closet URL the
  // script already resolves from the "My Closet" header link, cached in chrome.storage), and look for a live listing whose
  // normalized title exactly equals the item's title (or the 80-char trimmed title that was actually posted; the same
  // poshRemTitleMatches rules the removal flow uses). Evidence-based only: no invented endpoints. It reuses (a) the closet page and
  // its `?query=<words>` search that the removal flow already relies on, parsed from the fetched HTML with the same card selectors,
  // and (b) GET /vm-rest/posts/<id> (the endpoint fas-posh-shipping.js already uses) to confirm a matched card is still available.
  // Returns {state:'dup', id, url, title} | {state:'clear', ...} | {state:'failed', reason}. Never throws. Fails OPEN on 'failed'.
  const POSH_APP_VER = '2.55';
  async function poshFetchText(url, deadline) {
    const left = deadline - Date.now();
    if (left < 1500) return { ok: false, status: 0, error: 'time_budget_exhausted' };
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => { try { ctl.abort(); } catch (e) {} }, Math.min(9000, left)) : null;
    try {
      const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'text/html,application/json' }, signal: ctl ? ctl.signal : undefined });
      const text = await res.text();
      return { ok: res.ok, status: res.status, text: text };
    } catch (e) {
      return { ok: false, status: 0, error: String((e && e.message) || e).slice(0, 100) };
    } finally { if (timer) clearTimeout(timer); }
  }
  // Cards from a fetched HTML string, grouped by 24-hex listing id (same sources as poshRemCollectClosetCards, DOMParser edition).
  function poshCardsFromHtml(html) {
    const byId = new Map();
    let doc = null;
    try { doc = new DOMParser().parseFromString(html, 'text/html'); } catch (e) { return byId; }
    const soldEl = /^\s*(sold|not for sale|nfs)\s*$/i;
    doc.querySelectorAll('a[href*="/listing/"]').forEach((a) => {
      const href = a.getAttribute('href') || '';
      const id = extractPoshmarkListingId(href);
      if (!id) return;
      let abs = href; try { abs = new URL(href, location.origin).href; } catch (e) {}
      if (!byId.has(id)) byId.set(id, { id: id, href: abs, texts: [], sold: false });
      const entry = byId.get(id);
      const push = (raw) => { const t = String(raw == null ? '' : raw); if (t.trim()) entry.texts.push(t); };
      a.querySelectorAll('.tile-grid-redesign__title').forEach((el) => push(el.textContent));
      a.querySelectorAll('img[alt]').forEach((img) => push(img.getAttribute('alt')));
      if (!/covershot/i.test(a.className)) push(a.textContent);
      // Sold / not-for-sale badge: only an element whose OWN text is exactly the badge text (never a title that contains "sold").
      let node = a;
      for (let up = 0; up < 4 && node; up++, node = node.parentElement) {
        const ids = new Set(Array.from(node.querySelectorAll('a[href*="/listing/"]')).map((x) => extractPoshmarkListingId(x.getAttribute('href') || '')).filter(Boolean));
        if (ids.size > 1) break;
        node.querySelectorAll('[class*="sold" i],[class*="inventory-tag" i],[class*="not-for-sale" i],[class*="nfs" i]').forEach((b) => { if (soldEl.test(b.textContent || '')) entry.sold = true; });
      }
    });
    return byId;
  }
  async function poshPostStatus(id, deadline) {
    const r = await poshFetchText('/vm-rest/posts/' + id + '?app_version=' + POSH_APP_VER + '&_=' + Date.now(), deadline);
    if (!r.ok) return { known: false, httpStatus: r.status, error: r.error || null };
    try {
      const j = JSON.parse(r.text);
      const post = (j && (j.data || j.post)) || j;
      const st = post && (post.status || (post.inventory && post.inventory.status));
      return { known: typeof st === 'string', status: typeof st === 'string' ? st : null, httpStatus: r.status };
    } catch (e) { return { known: false, httpStatus: r.status, error: 'bad_json' }; }
  }
  async function fasPoshClosetDupCheck(item) {
    const t0 = Date.now();
    const deadline = t0 + 20000;
    const fail = (reason, ctx) => { const out = { state: 'failed', reason: reason, ms: Date.now() - t0 }; tInfo('closet_check_result', 'Closet check could not complete: ' + reason, Object.assign({ state: 'failed' }, ctx || {}, { reason: reason })); return out; };
    try {
      if (!poshRemNorm(item && item.title)) return fail('item_has_no_title');
      const closetUrl = await resolvePoshmarkClosetUrl();
      let path = '';
      try { path = new URL(closetUrl, location.origin).pathname.replace(/\/+$/, ''); } catch (e) {}
      if (!/^\/closet\/[^/]+$/.test(path)) return fail('no_closet_url', { closetUrl: closetUrl ? String(closetUrl).slice(0, 80) : null });
      const base = new URL(path, location.origin).href;
      const bare = await poshFetchText(base, deadline);
      if (!bare.ok) return fail('closet_page_http_' + (bare.status || 'error'), { status: bare.status, error: bare.error || null });
      const all = poshCardsFromHtml(bare.text);
      if (!all.size) return fail('closet_html_has_no_listing_cards', { htmlBytes: (bare.text || '').length });
      const queries = [];
      [poshRemSearchQuery(item.title, 5), poshRemSearchQuery(item.title, 3)].forEach((q) => { if (q && queries.indexOf(q) === -1) queries.push(q); });
      let queryOk = 0, queryFail = 0;
      for (const qy of queries) {
        const r = await poshFetchText(base + '?query=' + encodeURIComponent(qy), deadline);
        if (!r.ok) { queryFail++; continue; }
        queryOk++;
        poshCardsFromHtml(r.text).forEach((e, id) => {
          if (!all.has(id)) all.set(id, e);
          else { const cur = all.get(id); cur.texts = cur.texts.concat(e.texts); cur.sold = cur.sold || e.sold; }
        });
      }
      const matches = [];
      all.forEach((e) => { if (e.texts.some((t) => poshRemTitleMatches(t, item.title))) matches.push(e); });
      if (!matches.length && queryOk === 0) return fail('closet_search_pages_failed', { queries: queries.length, queryFail: queryFail });
      let liveMatch = null;
      const checked = [];
      for (const m of matches.slice(0, 5)) {
        const ps = await poshPostStatus(m.id, deadline);
        let live;
        if (ps.known) live = !/sold|not.?for.?sale|deleted|removed|draft|expired/i.test(ps.status);
        else live = !m.sold;
        checked.push({ id: m.id, cardSold: !!m.sold, apiStatus: ps.status || null, apiHttp: ps.httpStatus || null, live: live });
        if (live && !liveMatch) liveMatch = m;
      }
      const ctx = { scanned: all.size, queries: queries.length, queryOk: queryOk, queryFail: queryFail, matches: matches.length, checked: checked, ms: Date.now() - t0 };
      if (liveMatch) {
        tInfo('closet_check_result', 'Found a live listing in your closet with the same title', Object.assign({ state: 'dup' }, ctx));
        return { state: 'dup', id: liveMatch.id, url: liveMatch.href, live: checked.filter((c) => c.live).map((c) => { const m = matches.find((x) => x.id === c.id); return { id: c.id, url: m && m.href }; }), truncated: matches.length > 5, ms: Date.now() - t0, ctx: ctx };
      }
      tInfo('closet_check_result', matches.length ? 'Same title found only on sold or inactive listings; safe to post' : 'No listing with this title in your closet; safe to post', Object.assign({ state: 'clear' }, ctx));
      return { state: 'clear', ms: Date.now() - t0, ctx: ctx };
    } catch (e) {
      return fail('exception', { error: String((e && e.message) || e).slice(0, 140) });
    }
  }

  // Skip an item that is already live in the closet: report the EXISTING listing to the backend (so it stops re-queueing), advance
  // the queue like any other skip, and explain it. Nothing is published and nothing is deleted.
  async function poshSkipAsDuplicate(item, index, total, autoPublish, dup, stage) {
    const ctx = { stage: stage, existingListingId: dup.id, existingUrl: dup.url ? String(dup.url).slice(0, 120) : null, checks: dup.ctx || null };
    tWarn('dup_closet_title', 'Already listed on Poshmark with the same title; skipped to avoid a duplicate', ctx);
    clearPoshNavRetryState();
    clearPoshPublishAttemptState();
    tStep('Recording the existing listing', 'Telling FindA.Sale this item is already on Poshmark so it stops being queued');
    // Several identical-title live listings: the first one is not necessarily THIS item's, so only a lone match is saved as its id.
    const dupPick = (typeof self !== 'undefined' && self.FAS_LISTING_REF && self.FAS_LISTING_REF.pickPostedListing) ? self.FAS_LISTING_REF.pickPostedListing('POSHMARK', dup.live || [], !!dup.truncated) : { ref: null };
    await fasPoshMarkListed(item.id, dupPick.ref ? { remoteListingId: dupPick.ref.remoteListingId, remoteListingUrl: dupPick.ref.remoteListingUrl } : {});
    await fasPoshAdvance(item.id);
    tProblem({ code: 'dup_closet_title', title: 'Already listed on Poshmark', what: 'Your live Poshmark closet already has a listing with this exact title, so this item was skipped to avoid a duplicate.', why: 'Poshmark itself shows the item is live, even though FindA.Sale did not have a record of it. The existing listing was recorded in FindA.Sale.', next: (total && (index + 1) < total && autoPublish) ? 'Nothing was published or deleted. Moving on to the next item in a few seconds.' : 'Nothing was published or deleted.', ctx: ctx });
    tEnd('Skipped: already live in your closet', { existingListingId: dup.id });
    const more = (index + 1) < total;
    const msg = '<b>FindA.Sale</b><div style="margin-top:6px">Skipped <b>' + escapeHtml(item.title || 'this item') + '</b> -- it is already live in your Poshmark closet, so it was not published again.</div>';
    if (more && autoPublish) {
      overlay(msg + '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Auto-publish is on -- moving to the next item...</div>');
      await humanPause(4000, 5000);
      await navigateToPoshmarkCreateListing();
      return;
    }
    overlay(msg + (more ? button('fas-posh-next', 'Next item &#9654;', true) : '') + button('fas-posh-close', 'Close', false));
    const next = document.getElementById('fas-posh-next');
    if (next) next.onclick = async () => { await navigateToPoshmarkCreateListing(); };
    closeBtnHandler();
  }

  // BUG FIX 2026-09-04 (S-EXT-POSHMARK-REMOVAL-WRONG-PAGE, Patrick-directed live investigation --
  // the Jimmy Buffett listing 6a980d157fd46a9d294f562d never actually got removed, and the queue
  // silently advanced past it anyway leaving nothing to retry). Root cause, confirmed live via
  // Claude-in-Chrome MCP DOM inspection against Patrick's real, logged-in Poshmark tab (not
  // assumed): the LISTING DETAIL page (poshmark.com/listing/...) has NO delete control at all --
  // the "UNVERIFIED kebab menu" this function used to look for there doesn't exist on that page.
  // The real delete control lives ONLY on the EDIT page (poshmark.com/edit-listing/<id> -- the
  // detail-page URL and the edit URL were confirmed live to end in the same 24-hex-char id), as a
  // real, live-confirmed link: `<a data-et-name="delete" data-et-prop-listing_id="..."><h4> Delete
  // Listing</h4></a>`. Clicking it opens a confirm modal already present in the DOM (hidden until
  // triggered): a `.modal.simple-modal` whose text reads "Confirm Delete Listing Are you sure you
  // want to delete this item? No Yes" -- the confirm button is that SAME modal's own
  // `.btn--primary` "Yes" button. The edit page has several other `.modal.simple-modal` elements
  // with generic Yes/No buttons too (e.g. a brand-edit-3-times warning) -- MUST scope the query to
  // the modal whose own text contains "Delete Listing", never a page-wide "Yes" lookup, or this
  // could confirm the wrong dialog.
  function extractPoshmarkListingId(href) {
    const m = /([0-9a-f]{24})(?:[/?#]|$)/i.exec(href || '');
    return m ? m[1] : null;
  }

  function findVisiblePoshmarkDeleteConfirmModal() {
    return qa('.modal.simple-modal').find((m) => {
      if (m.hidden) return false;
      const style = getComputedStyle(m);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      return /delete listing/i.test(m.textContent) || /are you sure you want to delete this item/i.test(m.textContent);
    });
  }

  // BUG FIX 2026-09-04 (S-EXT-POSHMARK-DELETE-CONFIRM-HYDRATION-RACE, Patrick live report on a
  // SECOND real item, "Eagles Their Greatest Hits Vinyl Record": navigated to the correct
  // edit-listing page (closet-match + navigation fix above both confirmed working), but the
  // extension reported "couldn't confirm the delete action" and nothing happened. Diagnosed live
  // against Patrick's real, already-settled edit page (Claude-in-Chrome MCP): the exact same
  // click-delete-link -> find-modal -> find-Yes-button -> click-Yes logic this function already
  // used, replicated step by step, worked perfectly on the settled page -- realClick's synthetic
  // event dispatch DOES open the real confirm modal, and the "Yes" button IS found correctly. That
  // narrows the real difference to TIMING: this function ran immediately on the fresh
  // /edit-listing/ page load (content script fires at document_idle, which does not guarantee
  // Poshmark's React app has finished hydrating its click handlers yet) -- the exact same class of
  // SPA-hydration race this file already root-caused and fixed elsewhere via waitForFormReady /
  // waitForSelector (see those functions' own comments), just not yet applied to this newer delete
  // flow. Fixed by polling for BOTH the delete link and the confirm modal via the file's own
  // existing waitForSelector() helper instead of fixed sleeps, so a slow-to-hydrate page gets a
  // real chance to catch up instead of being checked exactly once.
  // Any currently-visible `.modal.simple-modal`, with NO text filter (unlike
  // findVisiblePoshmarkDeleteConfirmModal above, which only matches the delete-confirm dialog
  // itself) -- used below to catch a REPLACEMENT modal Poshmark may show after the "Yes" click is
  // accepted but the delete is refused server-side (e.g. an inline offer/bundle/sold error), which
  // would not match the delete-confirm-specific text filter.
  function findAnyVisiblePoshmarkSimpleModal() {
    return qa('.modal.simple-modal').find((m) => {
      if (m.hidden) return false;
      const style = getComputedStyle(m);
      return style.display !== 'none' && style.visibility !== 'hidden';
    });
  }

  // UNVERIFIED (2026-09-26, claude_docs/architecture/poshmark-delisting-notes.md) -- Poshmark's
  // exact wording/markup for a refused delete (active offer / active bundle / already sold, see
  // that file) has never been directly observed live in this codebase, unlike every selector
  // above it in this file. This is a best-effort keyword scan of a still-or-newly visible modal's
  // OWN text, using the same text-content-matching style findVisiblePoshmarkDeleteConfirmModal
  // already relies on -- deliberately scoped to the modal only, NEVER the whole page: this file's
  // own poshRemCollectClosetCards/findPoshmarkListingTitleEl comments above already document that
  // Poshmark's header nav permanently contains the literal words "My Offers" and "My Bundles" on
  // every edit-listing page load, blocked or not, so a page-wide text scan for "offer"/"bundle"
  // would misfire on every single attempt. If no modal is visible, or its text matches none of
  // these, this returns null and the caller falls back to the existing generic "delete unconfirmed"
  // retry path instead of guessing a classification.
  function classifyPoshmarkDeleteBlock() {
    const modal = findAnyVisiblePoshmarkSimpleModal();
    const text = modal ? norm(modal.textContent) : '';
    if (!text) return null;
    if (/\bsold\b/.test(text)) return 'sold';
    if (/\bbundle\b/.test(text)) return 'bundle';
    if (/\boffer\b/.test(text)) return 'offer';
    return null;
  }

  // UNVERIFIED (2026-09-26, claude_docs/architecture/poshmark-delisting-notes.md) -- the
  // edit-listing page's own Save control has never been directly observed live the way
  // findPoshmarkPublishButton's "List this item" text was (see that function's own bug-fix
  // history). Tries several plausible labels, same text-match style as findPoshmarkPublishButton,
  // so an unexpected real label just means this returns null (caller degrades to the existing
  // generic retry path) instead of clicking the wrong control.
  var POSHMARK_EDIT_SAVE_BUTTON_TEXTS = ['save changes', 'save', 'update listing', 'save listing'];
  function findPoshmarkEditSaveButton() {
    for (const t of POSHMARK_EDIT_SAVE_BUTTON_TEXTS) {
      const btn = findPoshmarkVisibleButtonByText(t);
      if (btn) return btn;
    }
    return null;
  }

  // UNVERIFIED (2026-09-26, claude_docs/architecture/poshmark-delisting-notes.md) -- implements the
  // one documented workaround for the active-offer delete block (Vendoo help center + multiple
  // reseller how-to guides, see that file's Sources): editing the listing's Size field and saving
  // auto-cancels any pending offer on it, letting a retried delete succeed. Reuses fillPoshmarkSize
  // (this file's own live-confirmed Size-dropdown mechanics from the CREATE-listing flow) on the
  // inference that the edit-listing page reuses the same Vue field components -- a reasonable but
  // NOT independently live-confirmed inference here (the brand-edit-3-times warning modal this
  // file already has to scope around on this same edit page confirms at least one other field is
  // editable here the same way, which is the basis for that inference). The exact size value picked
  // doesn't matter -- Poshmark's own auto-cancel fires on ANY size change -- and the listing is
  // about to be deleted anyway, so there is no need to change it back. Returns false (never true
  // on a guess) if the Size field can't be found/set or no Save control can be found, so the caller
  // never claims a workaround happened when it didn't.
  var POSHMARK_WORKAROUND_SIZE_CANDIDATES = ['S', 'M', 'L', 'XL', 'One Size'];
  async function attemptPoshmarkSizeEditCancelWorkaround(item) {
    const current = norm(item && item.size);
    const candidates = POSHMARK_WORKAROUND_SIZE_CANDIDATES.filter((s) => norm(s) !== current);
    let changed = false;
    for (const candidate of candidates) {
      if (await fillPoshmarkSize(candidate)) { changed = true; break; }
    }
    if (!changed) return false;
    const saveBtn = await waitForSelector(() => findPoshmarkEditSaveButton(), 4000);
    if (!saveBtn) return false;
    await humanPause(400, 900);
    realClick(saveBtn);
    // No known confirmation signal for "the save round-tripped" on this page (UNVERIFIED) -- a
    // fixed pause, not a polled wait, before the caller retries the delete click.
    await sleep(1500);
    return true;
  }

  // 2026-12-23: ask the background right before every remove click (same account, not paused). A refusal
  // halts this run here: nothing is clicked, reported or advanced.
  async function fasMayRemove(platform, item) {
    let r = null;
    try { r = await chrome.runtime.sendMessage({ type: 'fasConfirmRemoval', platform: platform, itemId: item && item.id }); } catch (e) { r = null; }
    if (r && r.ok === true) return;
    console.log('[FAS] removal stopped before the click: ' + ((r && r.error) || 'no answer'));
    await new Promise(() => {});
  }
  async function deletePoshmarkListingOnEditPage(item, targetId, continueUrl, allowOfferWorkaround) {
    if (allowOfferWorkaround === undefined) allowOfferWorkaround = true;
    const deleteLink = await waitForSelector(() => document.querySelector('a[data-et-name="delete"]'), 8000);
    if (!deleteLink) return 'no_delete_link';
    // SAFETY 2026-09-04: the delete link itself carries the listing id it will delete
    // (data-et-prop-listing_id, live-confirmed to equal the id in the page URL). Assert it matches
    // the listing this queue entry actually navigated here to remove, so a mid-flow redirect or a
    // stale target can never delete a different listing.
    const linkListingId = deleteLink.getAttribute('data-et-prop-listing_id');
    if (targetId && linkListingId && linkListingId !== targetId) return 'listing_id_mismatch';
    await fasMayRemove('POSHMARK', item);
    realClick(deleteLink);
    const modal = await waitForSelector(() => findVisiblePoshmarkDeleteConfirmModal(), 6000);
    if (!modal) return 'no_confirm_modal';
    const yesBtn = await waitForSelector(
      () => Array.from(modal.querySelectorAll('button')).find((b) => /btn--primary/.test(b.className) && /^yes$/i.test((b.textContent || '').trim())),
      3000
    );
    if (!yesBtn) return 'no_confirm_button';
    await fasMayRemove('POSHMARK', item);
    realClick(yesBtn);
    // BUG FIX 2026-09-04 (S-EXT-POSHMARK-REMOVAL-TRANSITION-RACE): Poshmark navigates away from
    // the edit page immediately after a successful delete, tearing down this content script. Every
    // remaining step -- reporting the removal, advancing the queue index, and navigating to the
    // next item -- is therefore handed to background.js, which is a persistent worker and always
    // survives. Fire-and-forget on purpose: the dispatch must be initiated before teardown, and
    // must not be queued behind any further code in this function that might never run.
    //
    // VERIFY (2026-09-26, poshmark-delisting-notes.md): a click accepted by Poshmark's UI is not
    // the same as the delete actually taking effect server-side -- an active offer, an active
    // buyer bundle, or the item already being sold on Poshmark can all block the delete while the
    // confirm modal still closes normally. The one confirmed real signal for a genuine delete is
    // exactly the post-delete redirect the comment above already documents, so wait for that
    // navigation instead of assuming the click alone means success (this replaces the old
    // fire-the-success-message-immediately behavior with a real check).
    const verifyId = targetId || linkListingId;
    const navigatedAway = await waitForSelector(
      () => ((location.pathname.indexOf('/edit-listing/') === -1 || extractPoshmarkListingId(location.pathname) !== verifyId) ? true : null),
      6000
    );
    if (navigatedAway) {
      try {
        chrome.runtime.sendMessage({
          type: 'crossPlatformRemovalDeleted', platform: 'POSHMARK', itemId: item.id, continueUrl: continueUrl || null
        });
      } catch (e) {}
      try { sessionStorage.removeItem('fasPoshDeleteTargetId'); sessionStorage.removeItem('fasPoshDeleteTargetItem'); } catch (e) {}
      return 'deleted';
    }

    // Still on this exact listing's edit page after the "Yes" click -- the delete did not go
    // through. Classify why (best-effort -- see classifyPoshmarkDeleteBlock's own confidence note)
    // and branch three ways per poshmark-delisting-notes.md rather than treating every blocked
    // delete as the same generic "couldn't confirm" case.
    const blockReason = classifyPoshmarkDeleteBlock();
    if (blockReason === 'sold') return 'blocked_sold';
    if (blockReason === 'bundle') return 'blocked_bundle';
    if (blockReason === 'offer') {
      if (!allowOfferWorkaround) return 'blocked_offer_retry_exhausted';
      const workedAround = await attemptPoshmarkSizeEditCancelWorkaround(item);
      if (!workedAround) return 'blocked_offer_workaround_failed';
      // One retry only (allowOfferWorkaround=false) -- if the listing is STILL offer-blocked after
      // a real size change+save, retrying the workaround again is unlikely to help and risks a
      // runaway edit loop, so fall through to the bounded generic retry path instead.
      return await deletePoshmarkListingOnEditPage(item, targetId, continueUrl, false);
    }
    return 'delete_unconfirmed';
  }

  // Removal reporting, queue advance and continue-navigation now live in background.js (driven by
  // the crossPlatformRemovalDeleted / crossPlatformRemovalSkipped / crossPlatformRemovalAttemptFailed
  // messages this file sends) -- it survives the page teardown Poshmark's post-delete redirect
  // causes here, which this content script does not.

  // BUG FIX 2026-09-04 (S-EXT-POSHMARK-REMOVAL-WRONG-TITLE-EL, Patrick live report: navigated
  // correctly to the Jimmy Buffett listing page via the closet-search fix, but the listing was
  // never actually deleted -- still live on Poshmark afterward, tab shared directly). Root cause,
  // confirmed live via direct DOM query on the real listing page: `document.querySelector('h1,
  // [class*="title" i]')` returns the FIRST element in DOCUMENT ORDER matching EITHER half of that
  // selector -- and Poshmark's own header nav has elements with class "...__subtitle caption" (My
  // Offers / My Bundles / My Likes / News), which the `[class*="title" i]` attribute selector also
  // matches, because "title" is a literal substring of "subtitle". Those nav elements sit earlier
  // in the DOM than the real listing title (class "listing__title--redesign"), so the query
  // returned "My Offers" instead of the real title -- onRightPage compared "my offers" against the
  // real title, found no match, and the code concluded (wrongly) that it wasn't on the right page,
  // skipping the delete attempt entirely and falling through to closet-search again instead.
  function findPoshmarkListingTitleEl() {
    const h1 = document.querySelector('h1');
    if (h1) return h1;
    // Fallback only if no real <h1> exists at all -- exclude "subtitle" classes explicitly so this
    // can't repeat the same collision.
    return qa('[class*="title" i]').find((el) => !/subtitle/i.test(el.className)) || null;
  }

  // ---- ID-FIRST REMOVAL (1.0.74, 2026-10-27) ------------------------------------------------------------------------------------
  // Live 2026-10-27, right after the 1.0.73 pickup-only sweep: three POLICY_INELIGIBLE removals came here carrying
  // listingRefs.POSHMARK, and all three were reported listing_not_found because this flow only ever searched the closet by
  // title. The Celestion speaker cabinet (6a982ae87789ea7d11785248) is LIVE -- its Poshmark title ("Celestion Vintage 30 G12
  // Guitar Speaker, 12-inch...") differs from the FindA.Sale title, so the title search could never find it. Both Brass Table
  // Lamps were already gone. The stored listing id is now checked FIRST with GET /vm-rest/posts/<id> (same-origin, read-only).
  // Live shapes, read 2026-10-27 on poshmark.com: a live post is returned top-level with status "published",
  // inventory.status "available", creator_id and creator_username; a deleted post is HTTP 200 with
  // { error: { errorType: "PostRemovedError", statusCode: 404 } }. Anything unclear falls back to the title search below.
  function poshRemovalListingId(item) {
    const refs = item && item.listingRefs && typeof item.listingRefs === 'object' ? item.listingRefs : null;
    const s = String((refs && refs.POSHMARK) || (item && item.remoteListingId) || '').trim();
    if (/^[0-9a-f]{24}$/i.test(s)) return s.toLowerCase();
    if (/^https?:\/\/(?:[a-z0-9-]+\.)*poshmark\.com\//i.test(s)) {
      const m = /\/(?:edit-)?listing\/(?:[^/?#]*-)?([0-9a-f]{24})(?:[/?#]|$)/i.exec(s);
      return m ? m[1].toLowerCase() : null;
    }
    return null;
  }

  // The signed-in seller's closet handle, from the resolved "My Closet" URL (poshmark.com/closet/<handle>).
  function poshClosetUsername(closetUrl) {
    const m = /\/closet\/([^/?#]+)/.exec(String(closetUrl || ''));
    if (!m) return null;
    try { return decodeURIComponent(m[1]).toLowerCase(); } catch (e) { return m[1].toLowerCase(); }
  }

  // Pure. Returns { kind: 'removed' | 'sold' | 'live_own' | 'live_other' | 'unknown', detail }.
  // live_own needs a positive creator match against the signed-in seller: never touch somebody else's post.
  function poshClassifyPostLookup(httpStatus, json, sellerUsername) {
    const err = json && typeof json === 'object' && json.error && typeof json.error === 'object' ? json.error : null;
    const errType = err ? String(err.errorType || err.type || '') : '';
    if (/PostRemoved|PostNotFound|PostDeleted|NotFoundError/i.test(errType)) return { kind: 'removed', detail: errType };
    if (httpStatus === 404 || httpStatus === 410) return { kind: 'removed', detail: 'http_' + httpStatus };
    if (err) return { kind: 'unknown', detail: 'error:' + errType };
    if (!(httpStatus >= 200 && httpStatus < 300)) return { kind: 'unknown', detail: 'http_' + httpStatus };
    let post = json && typeof json === 'object' ? json : null;
    if (post && post.data && typeof post.data === 'object' && !Array.isArray(post.data)) post = post.data;
    else if (post && post.post && typeof post.post === 'object') post = post.post;
    if (!post || !post.id) return { kind: 'unknown', detail: 'no_post' };
    const status = String(post.status || '').toLowerCase();
    const invStatus = String((post.inventory && post.inventory.status) || '').toLowerCase();
    if (status === 'removed' || status === 'deleted') return { kind: 'removed', detail: 'status:' + status };
    if (status === 'sold' || invStatus === 'sold_out' || invStatus === 'sold') return { kind: 'sold', detail: status + '/' + invStatus };
    if (status !== 'published') return { kind: 'unknown', detail: 'status:' + status };
    const creator = String(post.creator_username || (post.creator && post.creator.username) || '').toLowerCase();
    const seller = String(sellerUsername || '').toLowerCase();
    if (!creator || !seller) return { kind: 'unknown', detail: 'creator_unverified' };
    if (creator !== seller) return { kind: 'live_other', detail: 'creator_mismatch' };
    return { kind: 'live_own', detail: invStatus || status };
  }

  async function poshLookupPostById(id) {
    try {
      const res = await fetch('/vm-rest/posts/' + encodeURIComponent(id) + '?_=' + Date.now(), { credentials: 'include', headers: { 'Accept': 'application/json' } });
      let json = null;
      try { json = await res.json(); } catch (e) { json = null; }
      return { ok: true, status: res.status, json: json };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 120) };
    }
  }

  // Returns true when this run is fully handled (reported, or navigated to the edit page); false = fall back to the title search.
  // RESYNC_VERIFY items only ever report what they see here -- never a delete.
  async function poshRemoveByListingId(item, closetUrl) {
    const id = poshRemovalListingId(item);
    if (!id) return false;
    const verifyOnly = item.reason === 'RESYNC_VERIFY';
    const look = await poshLookupPostById(id);
    if (!look.ok) {
      console.log('[FAS Poshmark] removal: listing id check failed (' + look.error + ') -- falling back to the closet title search.');
      return false;
    }
    const verdict = poshClassifyPostLookup(look.status, look.json, poshClosetUsername(closetUrl));
    console.log('[FAS Poshmark] removal: listing id ' + id + ' -> ' + verdict.kind + ' (' + verdict.detail + ')');
    if (verdict.kind === 'removed') {
      try { sessionStorage.removeItem('fasPoshIdNav'); sessionStorage.removeItem('fasPoshDeleteTargetId'); sessionStorage.removeItem('fasPoshDeleteTargetItem'); sessionStorage.removeItem('fasPoshClosetSearchedFor'); } catch (e) {}
      if (verifyOnly) {
        try { chrome.runtime.sendMessage({ type: 'crossPlatformRemovalSkipped', platform: 'POSHMARK', itemId: item.id, reason: 'listing_not_found', verifyOnly: true, continueUrl: closetUrl || null }); } catch (e) {}
        return true;
      }
      overlay('<b>FindA.Sale</b><div style="margin-top:6px"><b>' + escapeHtml(item.title) + '</b> was already removed on Poshmark -- recorded as removed.</div>');
      try {
        chrome.runtime.sendMessage({ type: 'crossPlatformRemovalDeleted', platform: 'POSHMARK', itemId: item.id, note: 'already removed on Poshmark', continueUrl: closetUrl || null });
      } catch (e) {}
      return true;
    }
    if (verdict.kind === 'live_own') {
      if (verifyOnly) {
        try { chrome.runtime.sendMessage({ type: 'crossPlatformRemovalSkipped', platform: 'POSHMARK', itemId: item.id, reason: 'verify_still_live', verifyOnly: true, continueUrl: closetUrl || null }); } catch (e) {}
        return true;
      }
      // Loop guard: this tab was already sent to this listing's edit page a moment ago and did not arrive (the edit-page branch
      // clears the marker on arrival). Report a transient failure (bounded retry in background.js) instead of navigating again.
      let navGuard = null;
      try { navGuard = JSON.parse(sessionStorage.getItem('fasPoshIdNav') || 'null'); } catch (e) { navGuard = null; }
      if (navGuard && navGuard.id === id && navGuard.itemId === item.id && Date.now() - (navGuard.at || 0) < 10 * 60 * 1000) {
        try { sessionStorage.removeItem('fasPoshIdNav'); } catch (e) {}
        try { chrome.runtime.sendMessage({ type: 'crossPlatformRemovalAttemptFailed', platform: 'POSHMARK', itemId: item.id, reason: 'edit_page_not_reached', continueUrl: closetUrl || null }); } catch (e) {}
        return true;
      }
      sessionStorage.setItem('fasPoshDeleteTargetId', id); sessionStorage.setItem('fasPoshDeleteTargetItem', String(item.id)); // 1.0.90: bound to this item
      sessionStorage.setItem('fasPoshIdNav', JSON.stringify({ id: id, itemId: item.id, at: Date.now() }));
      sessionStorage.removeItem('fasPoshClosetSearchedFor');
      await humanPause(1200, 2200); // SAFETY FIX 2026-09-04 (S-EXT-POSHMARK-REMOVAL-PACING)
      location.href = 'https://poshmark.com/edit-listing/' + id; // fresh load lands in the /edit-listing/ branch of runPoshmarkRemovalQueue
      return true;
    }
    if (verdict.kind === 'sold' && !verifyOnly) {
      // Same permanent path as the edit page's blocked_sold result: Poshmark never allows deleting a sold listing.
      overlayWarn('This item shows as already sold on Poshmark -- Poshmark never allows deleting a sold listing, so this can\'t be automated. Please review it yourself.' + button('fas-posh-close', 'Close', false));
      try { chrome.runtime.sendMessage({ type: 'crossPlatformRemovalSkipped', platform: 'POSHMARK', itemId: item.id, reason: 'already_sold_on_poshmark_permanent', continueUrl: closetUrl || null }); } catch (e) {}
      return true;
    }
    return false; // live_other, unknown, or a sold listing on a verify run: today's title search decides
  }

  async function runPoshmarkRemovalQueue(item, index, total) {
    overlay('<b>FindA.Sale</b> \u2014 ' + (window.FAS_REMOVAL_REASON ? window.FAS_REMOVAL_REASON.overlayLine(item, index, total) : 'removing item ' + (index + 1) + ' of ' + total) + ': <b>' + escapeHtml(item.title) + '</b>\u2026');

    // Resolved ONCE per run and handed to background.js as `continueUrl` in every message below.
    // background.js owns the queue advance and the navigation to the next item now
    // (S-EXT-POSHMARK-REMOVAL-TRANSITION-RACE), so it needs a URL it can send this tab to that is
    // guaranteed to be a real closet page -- see resolvePoshmarkClosetUrl for why this is not just
    // the first /closet/ link on the page.
    const closetUrl = await resolvePoshmarkClosetUrl();

    // BUG FIX 2026-09-04 (S-EXT-POSHMARK-REMOVAL-WRONG-PAGE): on the edit page for the SAME item
    // this queue entry navigated here for (sessionStorage flag set below, right before navigating
    // away from the closet or the listing detail page) -- run the real delete flow confirmed live
    // against poshmark.com/edit-listing/6a980d157fd46a9d294f562d. See
    // deletePoshmarkListingOnEditPage's comment above for the full evidence. Nothing here advances
    // the queue locally any more: background.js decides whether a failure is transient (retry the
    // same item) or permanent (skip it), and drives every navigation from there.
    if (location.pathname.indexOf('/edit-listing/') !== -1 && item.reason !== 'RESYNC_VERIFY') {
      const pageId = extractPoshmarkListingId(location.pathname);
      const targetId = sessionStorage.getItem('fasPoshDeleteTargetId');
      // 1.0.90: the target must belong to THIS item. A stale target left by an earlier item's removal never deletes the page the
      // tab happens to land on for a later item.
      const targetItem = sessionStorage.getItem('fasPoshDeleteTargetItem');
      if (pageId && targetId && pageId === targetId && targetItem === String(item.id)) {
        try { sessionStorage.removeItem('fasPoshIdNav'); } catch (e) {} // 1.0.74: arrived (see poshRemoveByListingId's loop guard)
        const result = await deletePoshmarkListingOnEditPage(item, targetId, closetUrl);
        // Every outcome below is terminal for this target (deleted, a permanent or a retriable failure that re-plans from the closet).
        try { sessionStorage.removeItem('fasPoshDeleteTargetId'); sessionStorage.removeItem('fasPoshDeleteTargetItem'); } catch (e) {}
        if (result === 'deleted') {
          overlay('<b>FindA.Sale</b><div style="margin-top:6px">Removed <b>' + escapeHtml(item.title) + '</b> from Poshmark.</div>');
          // Deliberately nothing else: the crossPlatformRemovalDeleted message already dispatched
          // inside deletePoshmarkListingOnEditPage hands reporting, advancing and continuing to
          // background.js, which survives the redirect Poshmark fires immediately after a delete.
          return;
        }
        if (result === 'blocked_sold') {
          // PERMANENT, non-retriable (2026-09-26, poshmark-delisting-notes.md): a listing that has
          // actually sold on Poshmark itself can never be deleted or edited there again, no matter
          // how many times this is retried -- unlike every other failure path in this function,
          // this must never be re-attempted. crossPlatformRemovalSkipped (not
          // crossPlatformRemovalAttemptFailed) reports it and moves the queue on immediately, the
          // same permanent-skip call this file already uses for a genuinely unmatchable title.
          overlayWarn('This item shows as already sold on Poshmark -- Poshmark never allows deleting a sold listing, so this can\'t be automated. Please review it yourself.' + button('fas-posh-close', 'Close', false));
          try {
            chrome.runtime.sendMessage({
              type: 'crossPlatformRemovalSkipped', platform: 'POSHMARK', itemId: item.id, reason: 'already_sold_on_poshmark_permanent', continueUrl: closetUrl || null
            });
          } catch (e) {}
          return;
        }
        if (result === 'blocked_bundle') {
          // RETRIABLE, but not by anything this extension can force (2026-09-26,
          // poshmark-delisting-notes.md): unlike the offer case there is no size-edit trick that
          // clears a buyer bundle -- only the buyer/bundle itself clearing does. Deliberately
          // reuses the SAME crossPlatformRemovalAttemptFailed / FAS_REMOVAL_MAX_ATTEMPTS bounded
          // retry-then-permanent-skip mechanism background.js already applies to every other
          // transient failure below, rather than a new status -- this leaves the item queued for a
          // later retry instead of marking it removed or failing it outright on first sighting.
          overlayWarn('This item is in an active buyer bundle on Poshmark, which blocks deleting it right now -- will retry later.' + button('fas-posh-close', 'Close', false));
          try {
            chrome.runtime.sendMessage({
              type: 'crossPlatformRemovalAttemptFailed', platform: 'POSHMARK', itemId: item.id, reason: 'active_bundle_block', continueUrl: closetUrl || null
            });
          } catch (e) {}
          return;
        }
        overlayWarn('Found the edit page but couldn\'t confirm the delete action (' + escapeHtml(result) + ') -- please remove it yourself.' + button('fas-posh-close', 'Close', false));
        // Transient by nature (page/modal not hydrated yet, a mid-flow redirect, or an offer-block
        // whose size-edit workaround didn't take): background.js retries this same item and only
        // treats it as permanent after 3 failed attempts.
        try {
          chrome.runtime.sendMessage({
            type: 'crossPlatformRemovalAttemptFailed', platform: 'POSHMARK', itemId: item.id, reason: result, continueUrl: closetUrl || null
          });
        } catch (e) {}
        return;
      }
    }

    // 1.0.74: the stored Poshmark listing id decides first (removed / live / sold); the title search below is the fallback.
    if (await poshRemoveByListingId(item, closetUrl)) return;

    // Fallback path only: if the flow lands on a listing DETAIL page some other way, hop to the
    // real edit page where the delete control actually lives (BUG FIX 2026-09-04, see comment
    // block above). The normal closet path below skips this hop entirely.
    if (location.pathname.indexOf('/listing/') === 0 || location.pathname.indexOf('/listing/') > 0) {
      const pageTitleEl = findPoshmarkListingTitleEl();
      const onRightPage = !!pageTitleEl && poshRemTitleMatches(pageTitleEl.innerText || pageTitleEl.textContent, item.title);
      if (onRightPage) {
        const listingId = extractPoshmarkListingId(location.href);
        if (listingId) {
          sessionStorage.setItem('fasPoshDeleteTargetId', listingId); sessionStorage.setItem('fasPoshDeleteTargetItem', String(item.id)); // 1.0.90: bound to this item
          // SAFETY FIX 2026-09-04 (S-EXT-POSHMARK-REMOVAL-PACING, precautionary -- Patrick live
          // report of a runaway burst of activity in background.js's own console, several
          // messages/sec, exact trigger not confirmed since the console cleared before it could be
          // captured). This file's own navigation points in the removal flow had zero pacing
          // between them, unlike every other queue-advance flow in this file (see humanQueueDelay/
          // humanPause used elsewhere) -- added defensively here and at the navigation points
          // below regardless of the exact root cause, since rapid unpaced automated navigation is a
          // real risk on its own (Poshmark bot-detection) independent of what caused this specific
          // incident.
          await humanPause(1200, 2200);
          location.href = 'https://poshmark.com/edit-listing/' + listingId; // fresh load lands in the /edit-listing/ branch above
          return;
        }
        // Couldn't extract an id -- fall through to the closet-search retry path below rather than
        // getting stuck (same non-advancing, retry-friendly behavior as the other failure paths).
      }
    }

    // Otherwise: on the closet (or some other page) -- find the matching listing and go straight
    // to its edit page.
    // 2026-09-23: (1) wait (250ms polls, up to ~8s) for listing tiles to render before the first
    // scan -- document_idle does not mean Poshmark's grid has hydrated; (2) a match is only TRUSTED
    // on a `?query=` search page. The unfiltered closet renders only the first 48 listings, so a
    // "unique" match there cannot rule out an identically-titled listing further down; the search
    // results page lists every listing matching the query, so uniqueness there is meaningful.
    const onClosetPage = location.pathname.indexOf('/closet/') !== -1;
    const onClosetSearch = onClosetPage && /[?&]query=/.test(location.search);
    let match = null;
    if (onClosetPage) {
      const tilesDeadline = Date.now() + 8000;
      while (Date.now() < tilesDeadline && !document.querySelector('a[href*="/listing/"]')) await sleep(250);
    }
    if (onClosetSearch) match = findPoshmarkClosetMatchByTitle(item.title);
    if (!match) {
      if (!closetUrl) {
        // No closet URL resolvable from this page OR from the cache -- there is no page this flow
        // could navigate to in order to make progress on this item, on this attempt or any later
        // one. Permanent skip so it can never block the rest of the queue.
        overlayWarn('Couldn\'t find your Poshmark closet from this page -- skipped "' + escapeHtml(item.title) + '".' + button('fas-posh-close', 'Close', false));
        try {
          chrome.runtime.sendMessage({
            type: 'crossPlatformRemovalSkipped', platform: 'POSHMARK', itemId: item.id, reason: 'no_closet_url', continueUrl: null
          });
        } catch (e) {}
        return;
      }
      // Closet search (see the 2026-09-04 S-EXT-POSHMARK-CLOSET-SEARCH-NEVER-EXECUTES and
      // S-EXT-POSHMARK-SEARCH-URL-FROM-WRONG-PAGE notes in version history: a real form submit is a
      // full navigation to <closet-url>?query=..., so navigate there directly; the fresh load re-runs
      // this function). 2026-09-23: the query is now the first ~5 significant words (<= 40 chars)
      // instead of the full title, with ONE wider pass (first 2 words) if that finds nothing.
      // Guarded by a sessionStorage stage flag keyed on this item's title so an unmatchable item
      // falls through to the "no confident match" branch instead of navigating in a loop.
      let searchState = null;
      try { searchState = JSON.parse(sessionStorage.getItem('fasPoshClosetSearchedFor') || 'null'); } catch (e) { searchState = null; }
      const stage = (searchState && searchState.title === item.title) ? (searchState.stage | 0) : 0;
      const stageQueries = [poshRemSearchQuery(item.title, 5), poshRemSearchQuery(item.title, 2)]
        .filter((q, i, arr) => q && arr.indexOf(q) === i);
      if (stage < stageQueries.length) {
        sessionStorage.setItem('fasPoshClosetSearchedFor', JSON.stringify({ title: item.title, stage: stage + 1 }));
        const closetLoc = new URL(closetUrl);
        const searchUrl = closetLoc.origin + closetLoc.pathname + '?query=' + encodeURIComponent(stageQueries[stage]);
        await humanPause(1200, 2200); // SAFETY FIX 2026-09-04 (S-EXT-POSHMARK-REMOVAL-PACING)
        location.href = searchUrl; // fresh load re-runs this function against the filtered grid
        return;
      }
      sessionStorage.removeItem('fasPoshClosetSearchedFor');
    }
    if (!match) {
      overlayWarn('No confident match for "' + escapeHtml(item.title) + '" in your closet (zero or more than one found) -- skipped, not guessed.' + button('fas-posh-close', 'Close', false));
      // BUG FIX 2026-09-04, REVISED same day (S-EXT-POSHMARK-REMOVAL-ADVANCE-ON-FAILURE): this
      // branch is a PERMANENT skip, not a retry. Live-confirmed same session (Patrick's real
      // queue) that leaving it un-advanced was the wrong call here: a genuinely unmatchable
      // historical item (title doesn't resolve to any closet listing at all, even after a real
      // ?query= search has run -- not a transient lazy-load gap) blocked the ENTIRE rest of the
      // queue forever, including other real items behind it (e.g. an "Eagles..." item with no
      // closet match blocked the Jimmy Buffett item queued after it). crossPlatformRemovalSkipped
      // tells background.js to record the skip and move on immediately. The edit-page
      // delete-failure branch above stays a RETRY (crossPlatformRemovalAttemptFailed) -- that one
      // IS a plausibly transient failure for the exact item currently mid-flow.
      try {
        chrome.runtime.sendMessage({
          type: 'crossPlatformRemovalSkipped', platform: 'POSHMARK', itemId: item.id, reason: poshRemLastMatchCount === 0 ? 'listing_not_found' : 'no_confident_closet_match', verifyOnly: item.reason === 'RESYNC_VERIFY', continueUrl: closetUrl || null
        });
      } catch (e) {}
      return;
    }
    // Navigate STRAIGHT to the edit page by listing id -- the listing-detail hop is deliberately
    // skipped (S-EXT-POSHMARK-CLOSET-MATCH-BY-LISTING-ID): live-confirmed that every closet href
    // carries the real 24-hex listing id and that Poshmark resolves /edit-listing/<id> by id while
    // ignoring the slug, so the detail page was a pure extra failure point in this flow.
    if (item.reason === 'RESYNC_VERIFY') {
      // Resync verify run: the listing IS in the closet -- report it and stop. Never delete.
      try { chrome.runtime.sendMessage({ type: 'crossPlatformRemovalSkipped', platform: 'POSHMARK', itemId: item.id, reason: 'verify_still_live', verifyOnly: true, continueUrl: closetUrl || null }); } catch (e) {}
      return;
    }
    sessionStorage.setItem('fasPoshDeleteTargetId', match.id); sessionStorage.setItem('fasPoshDeleteTargetItem', String(item.id)); // 1.0.90: bound to this item
    sessionStorage.removeItem('fasPoshClosetSearchedFor'); // 2026-09-23: a later retry of this item must search again
    await humanPause(1200, 2200); // SAFETY FIX 2026-09-04 (S-EXT-POSHMARK-REMOVAL-PACING) -- see comment above
    location.href = 'https://poshmark.com/edit-listing/' + match.id; // fresh load lands in the /edit-listing/ branch above
  }

  async function maybeRunPoshmarkRemoval() {
    let queued;
    try { queued = await chrome.runtime.sendMessage({ type: 'getRemovalQueueItemFor', platform: 'POSHMARK' }); } catch (e) { return false; }
    if (!queued || !queued.ok || !queued.item) return false;
    await runPoshmarkRemovalQueue(queued.item, queued.index, queued.total);
    return true;
  }

  (async () => {
    const ranRemoval = await maybeRunPoshmarkRemoval();
    if (!ranRemoval) start();
  })();
})();


// ---- Challenge / restriction page detector (2026-10-01; settle window 2026-10-06) ----------------
// If the marketplace replaces the page with a full-page bot check or an access-denied wall, tell the
// background worker so it pauses this marketplace (the organizer un-pauses it in the popup after looking
// at their account). A transient interstitial that clears by itself ("Just a moment...") does NOT pause:
// the logic and timing constants live in the shared fas-challenge.js (loaded before this file).
// This code never interacts with the challenge.
(function fasChallengeDetector() {
  const PLATFORM = 'POSHMARK';
  try {
    if (window.__FAS_CHALLENGE__) window.__FAS_CHALLENGE__.watch({ platform: PLATFORM });
  } catch (e) { /* never break the page script */ }
})();
