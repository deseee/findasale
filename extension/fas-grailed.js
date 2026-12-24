/* FindA.Sale — content script on grailed.com listing flow.
 * CODE-ONLY, UNTESTED (2026-08-18 dispatch): no Grailed seller account exists to verify this
 * session -- every selector below is a best-effort guess, never live-confirmed. Same hard rules
 * as fas-poshmark.js / fas-mercari.js / fas-vinted.js / fas-selectors.js (ADR-084):
 *   1. NEVER select by obfuscated CSS class -- label text / aria-label / role / structural
 *      anchors only.
 *   2. Auto-publish (clicking the final "List item" button) is a PRO/TEAMS-only, opt-in toggle
 *      threaded from popup.js -> background.js (fasGrailedAutoPublish) -> here, the SAME
 *      mechanism fas-craigslist.js already uses -- NOT a blanket "never" rule. Corrected
 *      2026-08-22 (S-EXT-AUTOPUBLISH-POLICY, Patrick-directed): this file previously hard-coded
 *      "never auto-click the final publish action" for every organizer regardless of the
 *      2026-07-17 locked decision (full automation including auto-publish is non-negotiable,
 *      PRO/TEAMS-only opt-in) -- that was a real deviation, not a faithful implementation of extra
 *      caution Patrick asked for. No evidence was found either way of a Grailed ban policy tied to
 *      automation/crosslisting specifically (weaker evidence than Poshmark/Mercari -- flagged to
 *      Patrick, absence of a ban signal defaults to automate per his stated policy). Auto-publish
 *      only fires when the Designer field was actually confirmed (see designerUnconfirmed below) --
 *      an unconfirmed Designer means Grailed's own required field may not be genuinely committed,
 *      so that case always falls back to the manual review overlay regardless of the toggle. When
 *      the toggle is off (organizer's own choice, or that fallback), this script still fills and
 *      stops exactly as before.
 *   3. HARD-STOP on any CAPTCHA/identity-verification/unrecognized interstitial.
 *   4. Every selector lookup is null-checked; a missing field logs console.warn and is skipped.
 *
 * *** UNVERIFIED -- HIGH PRIORITY to confirm live: the condition-wording mapping in this file
 * (mapGrailedCondition below) is the LOWEST-confidence field in this entire dispatch. The
 * commonly-cited wording "New/Never Worn, Gently Used, Used, Very Worn" was NOT confirmed against
 * any primary Grailed source this session -- it's the best available public reference, nothing
 * more. Confirm this against a real logged-in Grailed listing form before trusting it at scale. ***
 *
 * Designer/Brand is a CONSTRAINED autocomplete from a curated list, not free text -- if nothing
 * matches, Grailed's own flow requires filing a support request to add a new designer, which this
 * extension cannot do. Per this dispatch's explicit instruction, a designer miss SKIPS the whole
 * listing (does not proceed to fill/show the rest of the form) rather than guessing or leaving it
 * unset, since an unmatched designer blocks Grailed's own submission anyway.
 *
 * Measurements (chest/length/waist/inseam etc., category-dependent) are a first-class field group
 * on Grailed distinct from "size" -- FindA.Sale's Item model captures neither size nor
 * measurements today (confirmed against schema.prisma). This file NEVER fabricates measurement
 * values; it leaves those fields untouched and tells the organizer, via the overlay, that Grailed
 * listings perform better with measurements added and they should add them manually.
 */
(function () {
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
  const GR_FIELD_NARR = {
    'Title': ['Typing the item name', 'Grailed caps names at 60 characters, so long titles are shortened.'],
    'Description': ['Writing the description', 'Copied from your FindA.Sale item.'],
    'Color': ['Choosing the colour', 'Grailed has a fixed colour list, so your colour is matched to the closest entry.'],
    'Size': ['Choosing the size', 'Grailed will not accept the listing without a size that fits the chosen category.'],
    'Condition': ['Choosing the condition', 'Your FindA.Sale condition is translated to Grailed\'s own condition names.'],
    'Style': ['Choosing the style', 'Grailed asks for a style tag; it is guessed from the brand and keywords, with "None" when nothing fits.'],
    'Price': ['Entering the price', 'Copied from your FindA.Sale price, rounded to whole dollars.'],
  };

  const LISTING_URL_HINT = 'https://www.grailed.com/sell'; // UNVERIFIED -- best-effort guess, not live-confirmed

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
  async function humanPause(minMs, maxMs) { await sleep(minMs + Math.random() * (maxMs - minMs)); }
  // Added 2026-08-20 (S-EXT-BATCH, P0) -- this file had no generic waitFor() helper (only the
  // more specialized waitForFormReady below), but disableInternationalShipping's fix needs to
  // poll for a single element the same way other files in this extension already do. Mirrors the
  // identical waitFor implementation already used in fas-content.js/fas-vinted.js/fas-mercari.js.
  function waitFor(getter, timeout = 8000) {
    return new Promise((resolve, reject) => {
      const first = getter();
      if (first) return resolve(first);
      const obs = new MutationObserver(() => {
        const el = getter();
        if (el) { obs.disconnect(); resolve(el); }
      });
      obs.observe(document.body, { childList: true, subtree: true });
      setTimeout(() => { obs.disconnect(); reject(new Error('timeout')); }, timeout);
    });
  }
  function norm(s) { return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase(); }
  // Added this pass (ported from fas-poshmark.js, live-Chrome-confirmed there this session): a
  // whole-word boundary check, used to stop short/compound-word queries from spuriously matching
  // as a bare substring of an unrelated word (e.g. "men" is a literal substring of "women" --
  // confirmed live on Poshmark this session that a "Women's" department query incorrectly matched
  // "Men" via raw substring scoring and picked the wrong department). This file's scoreMatch/
  // openerByLabel/optionElByText use the identical substring-scoring pattern that caused that bug,
  // so hardened defensively even though Grailed's specific Menswear/Womenswear spelling happens not
  // to collide today (no live Grailed failure reproduced this session).
  function wordBoundaryHas(text, want) {
    if (!text || !want) return false;
    const re = new RegExp('(^|[^a-z0-9])' + want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^a-z0-9])');
    return re.test(text);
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
  function escapeHtml(s) { return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // SAFETY GATE 2026-09-03 -- Grailed fashion-only allowlist pre-submit check (mirrors the
  // Craigslist prohibited-items pre-submit check in fas-craigslist.js, but INVERTED: Grailed is a
  // fashion/streetwear-only marketplace with no "prohibited items" blocklist -- instead the backend
  // registry (packages/backend/src/services/marketplaceEligibilityRules.ts, GRAILED rule,
  // CATEGORY_ALLOWLIST type) only lets an item through when its category/title contains at least
  // one fashion-related keyword. So this checks the OPPOSITE condition from every other platform
  // file in this extension: skip when NONE of the keywords below match (not when any DOES match).
  // Empty/blank category+title is ALSO treated as a non-match and skipped -- matches the backend
  // registry's own "can't confirm -> hidden by default" behavior for this specific allowlist rule,
  // the opposite default from the other platforms' blocklists (which pass through on empty data).
  // Runs as early as possible in start(), before any DOM interaction (no field filling, no
  // clicking) -- see start()'s own call site below.
  // EXTENDED S-CROSS-MARKETPLACE-COMPLIANCE-AUDIT-2026-09-18 (see claude_docs/audits/
  // cross-marketplace-compliance-audit-2026-09-18.md, kept in sync verbatim with the same-day
  // GRAILED backend registry edit): real grailed.com sub-categories with no prior keyword
  // match -- false-NEGATIVE fixes, same class as the tracksuit fix above.
  const GRAILED_FASHION_KEYWORDS = [
    'clothing', 'apparel', 'shirt', 't-shirt', 'tee', 'pant', 'trouser', 'jean', 'denim',
    'jacket', 'coat', 'outerwear', 'dress', 'skirt', 'suit', 'sportswear', 'activewear',
    'streetwear', 'sweatshirt', 'sweater', 'hoodie', 'shoe', 'sneaker', 'footwear', 'boot',
    'sandal', 'bag', 'backpack', 'wallet', 'belt', 'accessory', 'accessories', 'jewelry', 'jewellery', 'watch',
    'sunglasses', 'hat', 'cap', 'beanie', 'scarf', 'scarves', 'glove', 'sock', 'underwear', 'swimwear',
    'romper', 'jumpsuit', 'tracksuit', 'sweatpant',
    'short', 'shorts', 'blazer', 'tuxedo', 'vest', 'polo', 'tank', 'jersey', 'legging',
    'tie', 'glasses', 'slip-on',
    // ROUND 2 (see marketplaceEligibilityRules.ts's GRAILED rule, same comment): fragrance is
    // a real, active, non-fashion Grailed category confirmed live -- false-NEGATIVE fix.
    'fragrance', 'perfume', 'cologne',
  ];
  // BUG FIX 2026-09-05 (Patrick-reported live against the popup's own eligibility check, same bug
  // ported here to keep this content-script gate in sync -- see this function's own header comment,
  // "mirrors the backend registry"): plain substring matching false-positived two confirmed ways --
  // whole real words used in an unrelated sense ("clothing" inside "Clothing Rack", 'tee' inside
  // "Union TEE", 'backpack' inside "Backpack Cooler", 'belt' inside "Swim Cuffs with Belts") and
  // keywords embedded inside unrelated longer words ('tee' inside "Steel", 'cap' inside "Capitol
  // Records", 'hat' inside "That Latin Feeling", 'bag' inside "Polybagged"). See
  // packages/backend/src/services/marketplaceEligibilityRules.ts's identical fix (same session) for
  // the full DB-confirmed incident list -- ported here verbatim so the two never drift apart again.
  const GRAILED_FASHION_EXCLUDE_KEYWORDS = [
    'push-fit', 'push to connect', 'clothing rack', 'garment rack', 'cooler', 'training aid',
    // EXTENDED S-CROSS-MARKETPLACE-COMPLIANCE-AUDIT-2026-09-18: false-positive guard for the
    // new 'vest'-adjacent 'belt' risk noted this audit (same class as the fixes above).
    'belt sander', 'conveyor belt', 'seatbelt',
  ];
  function grailedHasWholeWordMatch(haystack, keyword) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('\\b' + escaped + '(e?s)?\\b', 'i').test(haystack);
  }
  function grailedFashionMismatchReason(category, title) {
    const haystack = (String(category || '') + ' ' + String(title || '')).toLowerCase();
    const NOT_FASHION_REASON = "Grailed is a fashion/streetwear-only marketplace — this item's category doesn't look like apparel, footwear, or accessories.";
    if (!haystack.trim()) return NOT_FASHION_REASON;
    const isFashion = GRAILED_FASHION_KEYWORDS.some((kw) => grailedHasWholeWordMatch(haystack, kw));
    const isExcluded = GRAILED_FASHION_EXCLUDE_KEYWORDS.some((kw) => haystack.indexOf(kw) !== -1);
    if (!isFashion || isExcluded) return NOT_FASHION_REASON;
    return null;
  }

  // BUG FIX 2026-08-20 (S-EXT-BATCH, P0, live-Chrome-confirmed): Grailed enforces a hard 60-char
  // cap on Item Name ("Must be 60 characters or less", confirmed verbatim on the live page) and
  // this file never truncated -- a 78-char real title was rejected outright. Truncates at the
  // last whole-word boundary <=60 chars so the title doesn't end mid-word; if even the first word
  // alone exceeds 60 chars (pathological case), hard-truncates to exactly 60. Only affects what's
  // typed into Grailed's own field -- item.title itself, and every other platform's title, are
  // untouched.
  function truncateGrailedTitle(title) {
    const t = String(title || '');
    if (t.length <= 60) return t;
    const cut = t.slice(0, 60);
    const lastSpace = cut.lastIndexOf(' ');
    return lastSpace > 0 ? cut.slice(0, lastSpace).trim() : cut;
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

  // BUG FIX 2026-08-25 round 11 (Patrick-confirmed live, screenshot): root cause of "Clicked List
  // item but couldn't confirm it went through" firing on every real auto-publish attempt, across
  // multiple sessions of otherwise-correct fills -- Grailed shows a "Verify Your Phone Number" modal
  // ("To use Grailed, we need to verify your phone number...") the FIRST time an account attempts to
  // publish a listing, blocking the real submission entirely. This explains everything the earlier
  // investigation found: no listing-creation network request ever fired (Grailed never got past this
  // gate), no visible field-validation error existed (this is an account-level requirement, not a
  // form problem), and it's independent of trusted vs synthetic clicks (Grailed's own button handler
  // opens this modal either way -- the click WAS registering, it just led here instead of publishing).
  // This is a one-time, account-level identity gate Patrick must complete himself with his real
  // phone -- exactly the class of interstitial this file's own header already commits to never
  // attempting to solve (HARD-STOP on any CAPTCHA/identity-verification/unrecognized interstitial).
  function looksLikePhoneVerification() {
    const lower = bodyText().toLowerCase();
    return lower.indexOf('verify your phone') !== -1 || lower.indexOf('verify your phone number') !== -1;
  }

  let bar;
  function ensureBar() {
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'fas-grailed-bar';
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
  function closeBtnHandler() { const c = document.getElementById('fas-gr-close'); if (c) c.onclick = () => bar && bar.remove(); }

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
    // Added [role="switch"] (BUG FIX 2026-08-19, S-EXT-BATCH-2, P1) -- toggle-switch semantics are
    // common on modern SPA forms (e.g. Grailed's international-shipping region toggles) and were
    // entirely absent from this candidate list before, a likely contributor to those toggles never
    // being found at all.
    // BUG FIX (this pass, defensive hardening ported from fas-poshmark.js's live-Chrome-confirmed
    // fix this session): raw `.indexOf(want)` matching is the same substring-collision pattern that
    // broke Poshmark's opener/option lookups (e.g. "category" as a raw substring of "sub-category").
    // Grailed's current field labels (Category/Sub-category/Size/Color/Condition) happen to still
    // resolve correctly by DOM order today (no live collision reproduced this session), but
    // wordBoundaryHas is strictly safer and costs nothing here.
    const candidates = qa('[role="combobox"], [role="button"], [role="switch"], button, select, div[tabindex]');
    const hit = candidates.find((c) => wordBoundaryHas(norm(c.getAttribute('aria-label') || c.textContent), want) && norm(c.textContent).length < 80);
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
  // BUG FIX (this pass, ported from fas-poshmark.js's live-Chrome-confirmed fix this session): the
  // old fallback was a raw substring test, which is especially dangerous for short values -- a size
  // code like "M"/"S"/"L" could match as a bare substring of ANY unrelated option text containing
  // that letter (live-confirmed on Poshmark: "M" matched a stray "Women" menu item). Switched to
  // wordBoundaryHas so the fallback only fires on a real whole-word match.
  function optionElByText(text) {
    const want = norm(text);
    const opts = qa('[role="option"], li[role="option"], [role="menuitem"], [role="menuitemradio"], li');
    return opts.find((o) => norm(o.textContent) === want) || opts.find((o) => wordBoundaryHas(norm(o.textContent), want) && norm(o.textContent).length < 60) || null;
  }

  // BUG FIX 2026-08-19 (S-EXT-BATCH-4, P0, live-Chrome-confirmed): Grailed's dropdowns are Radix UI
  // primitives (confirmed live: trigger buttons have id="radix-:xx:", aria-haspopup="menu",
  // aria-controls pointing at a portal-rendered content div). A plain el.click() opened the
  // "Department / Category" trigger reliably in one live test but the "Sub-category" trigger did NOT
  // open on two consecutive plain .click() calls (aria-expanded stayed "false") -- only a full
  // pointerdown+mousedown+pointerup+mouseup+click sequence at the element's real screen coordinates
  // reliably opened it. Using this sequence everywhere a dropdown trigger needs to be clicked removes
  // that flakiness instead of leaving it to chance.
  function syntheticClick(el) {
    const rect = el.getBoundingClientRect();
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const common = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, pointerId: 1, pointerType: 'mouse', button: 0 };
    el.dispatchEvent(new PointerEvent('pointerdown', common));
    el.dispatchEvent(new MouseEvent('mousedown', common));
    el.dispatchEvent(new PointerEvent('pointerup', common));
    el.dispatchEvent(new MouseEvent('mouseup', common));
    el.dispatchEvent(new MouseEvent('click', common));
  }
  // ADDED 2026-08-24 (S-EXT-ROUND6) -- see background.js's 'fasTrustedClick' handler for the full
  // rationale: live isTrusted instrumentation confirmed Grailed's Designer autocomplete requires a
  // genuinely browser-trusted click to open/select, which syntheticClick() above (dispatchEvent,
  // isTrusted:false) can never produce. This asks the background service worker to fire a REAL
  // click via chrome.debugger + CDP Input.dispatchMouseEvent at the element's current viewport
  // coordinates -- isTrusted:true, confirmed by the same mechanism Puppeteer/Playwright use.
  // Returns true/false for whether the background worker reports the click was actually dispatched
  // (NOT a guarantee the UI reacted the way we want -- callers must still verify the outcome
  // structurally, same as they now do for syntheticClick). Fails closed (returns false) if the
  // "debugger" permission isn't granted yet (stale/unreloaded extension), another debugger client
  // is already attached to this tab (e.g. real DevTools open), or extension messaging itself
  // fails for any reason -- callers should fall back to syntheticClick() in that case rather than
  // treat a false here as fatal.
  function trustedClick(el) {
    return new Promise((resolve) => {
      try {
        // BUG FIX 2026-08-25 round 15 (Patrick: "figure out exactly how to click that button...
        // stop assuming"). Two real problems fixed here, neither previously addressed: (1) this
        // function never scrolled `el` into view before reading its rect -- chrome.debugger's CDP
        // Input.dispatchMouseEvent clicks at raw VIEWPORT coordinates (real hit-testing, unlike
        // syntheticClick's dispatchEvent which targets the element directly regardless of where it
        // is on screen), so a Publish button that isn't fully in view when this runs would get a
        // click dispatched at the WRONG on-screen position -- possibly hitting nothing, or a
        // different element entirely, and reporting "success" from the debugger's point of view
        // (the mouse event dispatched fine) while never actually reaching the intended button. (2)
        // any attach/dispatch/detach failure was silently swallowed (resolve(false) with no reason
        // logged anywhere) -- meaning every prior round's "trustedClick failed" was a total black
        // box. Now scrolls into view, re-reads the rect fresh AFTER scrolling (never trusts a rect
        // computed before a scroll), and logs the actual background.js-reported error reason on any
        // failure so the next real run's console shows WHY, not just that it didn't work.
        el.scrollIntoView({ block: 'center' });
        setTimeout(() => {
          try {
            const r = el.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) { console.warn('[FAS Grailed] trustedClick: chrome.runtime.sendMessage unavailable (stale/unreloaded extension context) -- falling back to synthetic click.'); resolve(false); return; }
            chrome.runtime.sendMessage({ type: 'fasTrustedClick', x, y }, (resp) => {
              if (chrome.runtime.lastError) { console.warn('[FAS Grailed] trustedClick: sendMessage failed -- ' + chrome.runtime.lastError.message + ' -- falling back to synthetic click.'); resolve(false); return; }
              if (!resp || !resp.ok) { console.warn('[FAS Grailed] trustedClick: background reported failure -- ' + (resp && resp.error || 'no response') + ' -- falling back to synthetic click.'); resolve(false); return; }
              resolve(true);
            });
          } catch (e) { console.warn('[FAS Grailed] trustedClick: threw -- ' + (e && e.message || e) + ' -- falling back to synthetic click.'); resolve(false); }
        }, 250); // let the scroll settle before reading the real post-scroll rect
      } catch (e) { console.warn('[FAS Grailed] trustedClick: threw before scroll -- ' + (e && e.message || e) + ' -- falling back to synthetic click.'); resolve(false); }
    });
  }
  // Shared with fas-vinted.js's identical helper -- scores candidates by exact match first, then by
  // shared-word overlap (more shared words wins, shorter label breaks ties), instead of the old
  // first-substring-match which was prone to grabbing an unrelated option that merely contained one
  // matching word.
  // BUG FIX 2026-08-20 (S-EXT-BATCH-8, P0, live-Chrome-confirmed): extracted from bestScoringOption
  // so pickCategory's own cross-segment comparison (below) can score a specific text/want pair with
  // the EXACT same rules bestScoringOption uses internally, instead of a separately-hand-rolled
  // formula that silently drifted out of sync with it (an earlier version of this fix did exactly
  // that -- pickCategory's inline re-score didn't know about the substring fallback below, so a
  // genuinely-found match could still lose a cross-segment comparison to nothing). Returns null if
  // this text/want pair isn't a real candidate at all (mirrors the old `continue` behavior).
  // BUG FIX 2026-08-20 (S-EXT-BATCH-10, P0, live-Chrome-confirmed on fas-vinted.js's identical
  // scoring formula): flat overlap-count scoring (one point per shared whole word, shorter text
  // breaking ties) live-confirmed picking the WRONG option for a real query -- see fas-vinted.js's
  // bestScoringOption comment for the full live example ("tracksuits & sets" wrongly scored "Sets"
  // above "Tracksuits" purely for being shorter). Ported the same position-weighted fix here: each
  // matched word is weighted by its position in the query (earlier = more significant) instead of
  // counted flatly, since FindA.Sale's category segments consistently put the specific term first
  // and a broader catch-all after.
  // BUG FIX (this pass, ported from fas-poshmark.js's live-Chrome-confirmed fix this session): the
  // subOverlap fallback tier below used `tw.indexOf(w) !== -1 || w.indexOf(tw) !== -1` -- a raw
  // substring test. Live-confirmed on Poshmark this session that "men" is a literal substring of
  // "women" (wo-MEN), so a department query for a word containing "women" can spuriously score a
  // match against an unrelated "Men..." option, and since this tier rewards SHORTER matched text,
  // the wrong option can outscore the right one. Grailed's exact "Menswear"/"Womenswear" spelling
  // doesn't trigger this today ("menswear" has no "o", so it can't be a substring hit for a "women"
  // query), but the underlying scoring rule is the same landmine -- hardened to require whole-word
  // containment (wordBoundaryHas) so a word can never match merely because it's spelled inside a
  // longer, unrelated word.
  function scoreMatch(text, want) {
    if (text === want) return 100000;
    // BUG FIX 2026-08-24 round 3 (live-Chrome-confirmed via the new department-fallback code above --
    // that fallback speculatively scores EVERY remaining segment against a much wider option set than
    // this function was originally exercised against, and that surfaced a real pre-existing bug here):
    // `.split(' ').filter(Boolean)` keeps a bare "&" as its own "word" -- so ANY two option/segment
    // strings that both happen to contain a standalone ampersand (e.g. FindA.Sale's own "Tracksuits &
    // Sets" against Grailed's real "Bags & Luggage") shared that one "word" and scored a false
    // whole-word match. Live-confirmed: scoring "Tracksuits & Sets" (categoryText, always added to the
    // candidate pool) against Womenswear's real leaves picked "Bags & Luggage" -- a tracksuit -- purely
    // because both strings contain "&". Filtered out here: a token with no alphanumeric character is
    // punctuation, never a real matchable word.
    const hasAlnum = (w) => /[a-z0-9]/.test(w);
    const wantWords = want.split(' ').filter(Boolean).filter(hasAlnum);
    const textWords = text.split(' ').filter(Boolean).filter(hasAlnum);
    let weighted = 0;
    for (let i = 0; i < wantWords.length; i++) {
      if (textWords.indexOf(wantWords[i]) !== -1) weighted += (wantWords.length - i) * 100;
    }
    if (weighted > 0) return weighted - text.length * 0.01;
    // Fallback tier: a want-word contained inside a text-word or vice versa (either direction, 3+
    // chars to avoid noise like "a" matching everything, WHOLE-WORD only -- see BUG FIX above)
    // -- catches compound-word options like "Menswear"/"Womenswear" where a real segment ("men")
    // shares zero WHOLE words with the option text but is obviously the right match. Live-verified
    // directly: without this, scoring ["Menswear","Womenswear"] against "men" returned no match at
    // all. Scored far lower (x10 not x100) so a genuine whole-word match anywhere in the option set
    // always wins over this fallback.
    const subOverlap = wantWords.filter((w) => w.length >= 3 && textWords.some((tw) => tw.length >= 3 && (wordBoundaryHas(tw, w) || wordBoundaryHas(w, tw)))).length;
    if (subOverlap === 0) return null;
    return subOverlap * 10 - text.length;
  }
  function bestScoringOption(options, wantText) {
    const want = norm(wantText);
    let best = null;
    let bestScore = -1;
    for (const opt of options) {
      const text = norm(opt.textContent);
      if (!text) continue;
      const score = scoreMatch(text, want);
      if (score === null) continue;
      if (score > bestScore) { bestScore = score; best = opt; }
    }
    return best;
  }
  function setNativeValue(el, value) {
    // BUG FIX 2026-09-04 (findasale-dev, BUG MODE dispatch, live-Chrome-confirmed): console showed
    // "[FAS Grailed] Field \"Price\" -- error while filling, skipped: Illegal invocation" followed by
    // a top-level "Something went wrong filling this listing (Illegal invocation)" modal that
    // aborted the whole run(). Root cause: the branded native value-setter grabbed from
    // HTMLInputElement.prototype/HTMLTextAreaElement.prototype throws "Illegal invocation" (a
    // TypeError) when .call()'d against ANY element that isn't actually an instance of that exact
    // class -- e.g. a <select>, a Radix custom control, or any other node fieldByLabel's broad
    // label/substring fallback (or nearestControlAfter's loose CONTROL_SELECTOR match) can hand back
    // on a not-yet-fully-hydrated Grailed page. This function never verified el was actually the
    // matching type before calling the setter. Guarded with instanceof (checked against THIS
    // content script's own window.HTMLInputElement/HTMLTextAreaElement, which is the same branded
    // interface the setter itself is read from, so the check and the call agree) and falls back to
    // a plain assignment -- works on any real form control -- instead of letting the branded setter
    // throw.
    const isTextarea = el instanceof window.HTMLTextAreaElement;
    const proto = isTextarea ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
    if (setter && (isTextarea || el instanceof window.HTMLInputElement)) {
      setter.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function tryFill(fieldLabel, value, fillFn) {
    if (value === undefined || value === null || value === '') { T.info('field_empty', fieldLabel + ' has no value on the FindA.Sale item, left untouched'); return false; }
    const nar = GR_FIELD_NARR[fieldLabel];
    if (nar) T.step(nar[0], nar[1], { field: fieldLabel });
    try {
      const ok = await fillFn(value);
      if (!ok) { console.warn('[FAS Grailed] Field "' + fieldLabel + '" -- selector not found, skipped (UNVERIFIED -- confirm against live DOM).'); T.warn('field_not_found', fieldLabel + ' was not found or could not be set on the Grailed form; skipped, please check it', { field: fieldLabel }); }
      else T.ok(fieldLabel + ' set');
      return ok;
    } catch (e) {
      console.warn('[FAS Grailed] Field "' + fieldLabel + '" -- error while filling, skipped:', e && e.message);
      T.error('field_error', fieldLabel + ' threw while filling: ' + ((e && e.message) || e), { field: fieldLabel });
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

  // Designer/Brand: CONSTRAINED autocomplete, not free text. Returns 'matched' | 'no_match' |
  // 'field_missing' so the caller can decide whether to abort the whole listing (see
  // run()/fillListing() below) -- a designer miss is a hard stop for this platform specifically,
  // unlike the soft-skip pattern used for optional fields on the other three new scripts.
  async function fillDesigner(value) {
    // BUG FIX 2026-08-19 (S-EXT-BATCH-7, P0, live-Chrome-confirmed, root-caused after Patrick's
    // "Grailed still isn't filling out ANYTHING" report): the S-EXT-BATCH-5 version of this
    // function was wrong in THREE independent ways, all confirmed live against a real Grailed
    // sell form:
    //   1. openerByLabel('Designer') matched the WRONG element entirely -- a "Shop Popular
    //      Designers" PROMOTIONAL panel trigger (a curated shortcut widget of <a> links to
    //      Grailed's public /designers/* catalog pages), not the real field.
    //   2. The real field -- <input id="designer-autocomplete" placeholder="Designer (Select
    //      category first)"> -- is DISABLED until Category is set. run() called fillDesigner()
    //      BEFORE Category, so even targeting the right element would have hit a disabled input.
    //      Fixed at the call site in run(): pickCategory() now runs first.
    //   3. This field is NOT a standard React-controlled input -- the well-known "setNativeValue
    //      prototype-setter + dispatch input AND change" trick (used everywhere else in this file)
    //      actively BREAKS it: dispatching a 'change' event resets the typed value back to ''
    //      (live-confirmed: value was 'Bape' immediately after setting, then '' ~100ms after a
    //      'change' event fired). Dispatching ONLY 'input' (no 'change') is what keeps the typed
    //      value in place -- live-confirmed working, twice, with real suggestion results
    //      (typing "Bape" produced a real dropdown: Bape/Balenciaga/Eddie Bauer/Ted Baker/...).
    // The suggestion list itself is a plain <ul>/<li> structure (Grailed's own
    // "DesignersAndCollabs" module) with NO role attribute -- found by structural position
    // (visible <li> elements whose bounding box sits just below the input), not by its CSS-module
    // class name, consistent with this file's "never select by obfuscated class" rule.
    const el = document.querySelector('input[placeholder*="designer" i]') || document.getElementById('designer-autocomplete');
    if (!el) return 'field_missing';
    if (el.disabled) {
      console.warn('[FAS Grailed] Designer field is disabled -- Category must be set first. This should not happen if run() ordering is correct; skipping Designer.');
      return 'field_missing';
    }
    // BUG FIX 2026-08-24 round 5 (Patrick-directed -- "why isn't it defaulting to Not Listed?" --
    // and live-confirmed root cause via direct A/B test in Chrome DevTools against Patrick's real,
    // still-open draft): the old `el.focus()` here never actually opened Grailed's suggestion panel
    // at all -- confirmed live with a direct comparison: a synthetic `el.focus()`/`el.click()`
    // produced ZERO <li> options every time (matching every prior "typed_unconfirmed" result), but
    // this file's OWN existing `syntheticClick()` helper (the full pointerdown/mousedown/pointerup/
    // mouseup/click sequence, already used successfully elsewhere in this file for Radix menus)
    // opened the exact same panel reliably, live-confirmed twice, showing "Designer not listed / Not
    // sure" plus a Popular-designers list (Chrome Hearts/Prada/Carhartt/Dior/Raf Simons/Louis
    // Vuitton/Supreme/Rick Owens). Separately confirmed live that typing into the field via a
    // synthetic `input` event does NOT filter that list down to a real search match (the list stayed
    // on the same unfiltered Popular defaults after setting the value to "Adidas") -- Grailed's
    // search-as-you-type filtering itself appears to need a genuinely-trusted keyboard event, which a
    // content script cannot produce, matching this same file's already-documented Vinted-brand-search
    // class of limitation. Given a real filtered match can never be reliably confirmed this way, the
    // right behavior -- per Patrick's own direction -- is to open the panel for real (so it can be
    // scored at all) and, when no real scored match exists, click Grailed's own always-present
    // "Designer not listed / Not sure" option rather than leaving "Adidas" sitting typed and
    // unconfirmed. That option is real, always there, and committable -- confirmed live it's exactly
    // what a human organizer would click for a non-fashion brand like Adidas.
    // BUG FIX 2026-08-24 round 6 (Patrick-directed retest) -- ROOT CAUSE NOW CONFIRMED, and it is
    // NOT something a retry loop can reliably fix. Live-instrumented test (added temporary
    // capture-phase listeners on pointerdown/mousedown/pointerup/mouseup/click/focus and read
    // event.isTrusted directly): a real OS-level click on this input fires ALL SIX events with
    // isTrusted:true (including a 'focus' event) and opens the panel (6 <li> results) -- 2/2
    // real clicks succeeded. The exact same syntheticClick() pointer-event sequence used below
    // fires pointerdown/mousedown/pointerup/mouseup/click with isTrusted:false, fires NO 'focus'
    // event at all, and opens the panel 0/4 times across two separate controlled test runs
    // (3 of 4 in a bounded-retry loop, then 0/1 more in an isolated single-shot re-test
    // immediately after). This means: Grailed's Designer panel-open behavior requires a
    // genuinely browser-trusted user-input event (most likely gated on a trusted focus/pointerdown
    // per Grailed's own combobox implementation) -- a content script's dispatchEvent() calls, and
    // even a plain el.focus() (which the DOM spec itself defines as producing an untrusted
    // FocusEvent when called from script), can NEVER satisfy that gate, no matter how many times
    // or in what order they're retried. This is a real, confirmed browser-security-model boundary,
    // not a code bug -- the same reason a content script cannot fill a same-origin <input
    // type=file> or auto-solve a CAPTCHA. The retry loop below is kept as a harmless, low-cost
    // safety net for the rare case timing alone was the blocker, but it is NOT a reliable fix and
    // must not be reported as one -- this field will continue to fall through to
    // 'typed_unconfirmed' (or, when the panel does happen to open, to the 'not_listed' fallback)
    // on most real runs. Flagged to Patrick as a genuine platform limitation, not deferred as
    // unexplored.
    // BUG FIX 2026-08-24 round 6 follow-up (Patrick: "make it work, stop being shallow") -- now
    // tries a REAL trusted click (via background.js's chrome.debugger bridge, see trustedClick()
    // above) FIRST on every attempt, only falling back to the known-unreliable syntheticClick()
    // if trustedClick() itself reports failure (e.g. the "debugger" permission isn't active yet
    // because the unpacked extension hasn't been reloaded since this round shipped, or another
    // debugger client -- like real DevTools -- is already attached to this tab).
    let lis = [];
    let r = el.getBoundingClientRect();
    for (let attempt = 1; attempt <= 4; attempt++) {
      const usedTrusted = await trustedClick(el);
      if (!usedTrusted) syntheticClick(el);
      await sleep(500);
      el.value = String(value);
      el.dispatchEvent(new Event('input', { bubbles: true })); // NEVER dispatch 'change' here -- see comment above.
      await sleep(700); // suggestion list settle time, live-confirmed necessary
      r = el.getBoundingClientRect();
      lis = qa('li').filter((li) => {
        if (!li.offsetParent && li.getBoundingClientRect().width === 0) return false;
        const rr = li.getBoundingClientRect();
        return rr.width > 0 && rr.height > 0 && rr.top >= r.bottom - 5 && rr.top < r.bottom + 300 && Math.abs(rr.left - r.left) < 40;
      });
      if (lis.length) break;
      console.warn('[FAS Grailed] Designer suggestion panel did not open on attempt ' + attempt + '/4 (' + (usedTrusted ? 'trusted' : 'synthetic') + ' click) -- retrying.');
      el.blur();
      document.body.click();
      await sleep(400);
    }
    if (!lis.length) return 'typed_unconfirmed';
    // BUG FIX 2026-08-24 round 6 (Patrick-directed retest) -- CRITICAL correction: the round-5
    // comments below claiming syntheticClick() "confirmed live via screenshot" that a selection
    // committed were themselves not reliable -- a clean re-test this round (real isTrusted click
    // immediately followed by a syntheticClick on the SAME "Designer not listed" option, with the
    // panel confirmed open both times) showed the synthetic click did NOT commit: the field stayed
    // on its empty placeholder and the panel remained open, identical to a no-op. Grailed's real
    // committed state is unambiguous and checkable -- the input's value becomes the designer name
    // (or literally "Other" for the not-listed option) AND a
    // `button[aria-label="Clear selected designer"]` sibling appears (confirmed via a real click,
    // live DOM read of the parent container). So this function no longer trusts "the click fired"
    // as proof of success -- it now checks that structural signal afterward and only returns
    // 'matched'/'not_listed' when it's actually present. Given the round-6 isTrusted findings
    // above, expect this to resolve to 'typed_unconfirmed' on most real (non-manual) runs -- that
    // is the honest, correct outcome, not a regression.
    function designerCommitted() {
      return !!document.querySelector('button[aria-label="Clear selected designer" i]');
    }
    const opt = bestScoringOption(lis, value);
    if (opt) {
      if (!(await trustedClick(opt))) syntheticClick(opt);
      await sleep(300);
      el.blur();
      await sleep(150);
      if (designerCommitted()) return 'matched';
      // One more try with the other click mechanism before giving up -- if trustedClick()
      // reported success but the commit still didn't stick (timing), or if it silently no-op'd,
      // a plain syntheticClick() as a second attempt is free and occasionally still helps once the
      // panel is already open (unlike opening it, since opening was the harder trust-gated step).
      syntheticClick(opt);
      await sleep(300);
      el.blur();
      await sleep(150);
      if (designerCommitted()) return 'matched';
      console.warn('[FAS Grailed] Designer "' + value + '" suggestion click did not actually commit (no "Clear selected designer" control appeared afterward) -- leaving as unconfirmed for manual selection.');
      return 'typed_unconfirmed';
    }
    // No real scored match among the (unfiltered, since search-filter needs a trusted keystroke)
    // suggestion list -- try Grailed's own "Designer not listed / Not sure" rather than leaving the
    // typed text unconfirmed. norm() lowercases/collapses whitespace, so this matches regardless of
    // the nested "Don't worry, you can describe below" sub-line being concatenated in.
    const notListed = lis.find((li) => norm(li.textContent).indexOf('designer not listed') !== -1 || norm(li.textContent).indexOf('not sure') !== -1);
    if (notListed) {
      if (!(await trustedClick(notListed))) syntheticClick(notListed);
      await sleep(300);
      el.blur();
      await sleep(150);
      if (!designerCommitted()) {
        syntheticClick(notListed);
        await sleep(300);
        el.blur();
        await sleep(150);
      }
      if (designerCommitted()) {
        console.warn('[FAS Grailed] Designer "' + value + '" has no confirmable match in Grailed\'s suggestion list -- selected Grailed\'s own "Designer not listed / Not sure" instead. Describe the brand in the listing if you want it more specific.');
        return 'not_listed';
      }
      console.warn('[FAS Grailed] Designer "' + value + '" -- attempted to select "Designer not listed / Not sure" but the click did not commit (browser-trust limitation, see comment above). Leaving as unconfirmed for manual selection.');
      return 'typed_unconfirmed';
    }
    return 'typed_unconfirmed';
  }

  // BUG FIX 2026-08-19 (S-EXT-BATCH-2, P1): live-confirmed against Patrick's real Grailed test --
  // there is no separate "Market" tier field on the actual form at all (the earlier "Grails / Hype
  // / Sartorial / Core" concept doesn't correspond to anything on-screen); the real field is a
  // single combined "Department / Category" control. pickMarketTier() and its call site have been
  // removed rather than left as permanently-dead-on-arrival code -- it was never going to find a
  // field that doesn't exist.
  //
  // Shared select-aware fill, mirroring fillSize's existing dual-path pattern: try a native
  // <select> first (set value directly via matching <option> text -- no click/open needed, and
  // critically, clicking a native select programmatically does NOT reliably expose its options as
  // separately queryable DOM nodes, so the click+optionElByText path below would silently do
  // nothing against a real native select). Falls back to the custom-combobox click+optionElByText
  // pattern for non-native pickers. Live-confirmed necessary 2026-08-19: Color ("Select a Color")
  // and Condition ("Item Condition") were being filled with fillText() (typing free text into a
  // dropdown) before this fix, which cannot select an option in either a native select or a custom
  // combobox.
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
    if (opener.tagName === 'SELECT') {
      const opt = Array.from(opener.options).find((o) => norm(o.textContent) === norm(value) || norm(o.textContent).indexOf(norm(value)) !== -1);
      if (!opt) return false;
      opener.value = opt.value;
      opener.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    // BUG FIX 2026-08-19 (S-EXT-BATCH-4, P0, live-Chrome-confirmed): plain opener.click() was
    // confirmed unreliable against Grailed's Radix dropdown triggers (see syntheticClick's comment).
    // Also switched optionElByText -> bestScoringOption so a scored match wins instead of the first
    // substring hit.
    syntheticClick(opener);
    await sleep(400);
    // BUG FIX 2026-08-21 (S-EXT-BATCH, P0, live-Chrome-confirmed root cause of Size/Color -- and
    // any other fillSelectLike field -- never actually selecting despite opening correctly):
    // the page-wide `qa('[role="menuitem"]...').filter(offsetParent!==null)` query below used to
    // pull in Grailed's own persistent top-nav mega-menus (DESIGNERS / MENSWEAR / WOMENSWEAR
    // flyouts) alongside the real just-opened panel's options -- live-confirmed those nav flyouts
    // report `offsetParent !== null` even while visually closed (Grailed hides them via
    // opacity/pointer-events, not display:none), so a real Size panel with exactly 7 options
    // ("US XXS/EU 40" ... "US XXL/EU 58") returned 15 "visible" candidates once mixed with the nav's
    // own menuitems, several of which happened to out-score the real match. Live-confirmed the fix:
    // scope the option query to the panel's own `aria-controls` target (the SAME pattern
    // pickCategory already uses successfully a few functions up) -- 7 real options, zero
    // contamination, "M" -> "US M / EU 48-50 / 2" resolves and confirms correctly. Falls back to the
    // old page-wide scan only if the opener has no aria-controls at all (never observed live, but a
    // safe fallback rather than a hard failure).
    function scopedMenuItems(triggerEl) {
      const contentId = triggerEl.getAttribute && triggerEl.getAttribute('aria-controls');
      const content = contentId ? document.getElementById(contentId) : null;
      if (content) return Array.from(content.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]'));
      return qa('[role="menuitem"], [role="menuitemradio"], [role="option"], li[role="option"], li').filter((el) => el.offsetParent !== null);
    }
    const opt = bestScoringOption(scopedMenuItems(opener), value);
    if (!opt) return false;
    const pickedText = norm(opt.textContent);
    syntheticClick(opt);
    await sleep(250);
    // BUG FIX 2026-08-20 (S-EXT-BATCH, P0, live-Chrome-confirmed): this used to return true
    // unconditionally the instant a matching option was clicked -- live-confirmed Color stayed on
    // Grailed's own "Select a Color" placeholder after a run that logged ZERO warnings for it,
    // meaning the click landed on something (or timed out) without the value ever actually taking,
    // and the false "success" suppressed tryFill's own warning path entirely. Confirm the opener's
    // displayed text now actually reflects the picked value before reporting success (mirrors
    // pickCategory's own click-then-confirm discipline elsewhere in this file); one retry with a
    // freshly re-queried opener/option before giving up honestly.
    if (norm(opener.textContent).indexOf(pickedText) !== -1) return true;
    const openerFresh = openerByLabel(labelText) || opener;
    syntheticClick(openerFresh);
    await sleep(400);
    const optRetry = bestScoringOption(scopedMenuItems(openerFresh), value);
    if (!optRetry) return false;
    const pickedTextRetry = norm(optRetry.textContent);
    syntheticClick(optRetry);
    await sleep(250);
    return norm(openerFresh.textContent).indexOf(pickedTextRetry) !== -1;
  }

  // ===== MAPPED-FIRST CATEGORY PATH (added 2026-10-05, Grailed category taxonomy pass) =====
  // FindA.Sale's backend (grailedCategoryResolver) can now supply an exact Grailed leaf as
  // item.grailedCategoryPath = "Department > Category > Sub-category" (e.g. "Menswear > Tops >
  // Sweatshirts & Hoodies") plus grailedCategoryId / grailedCategorySource. When that field is
  // present, pickCategory() tries it FIRST and drives the real three-level picker by EXACT title at
  // each level (no fuzzy scoring, no eBay-name guessing). On ANY miss, ambiguity or error the
  // mapped path returns 'miss' and the legacy logic below runs unchanged. When the field is absent
  // none of this runs. The ordering constraint is preserved: Category (combined Department/Category
  // control) first, then Sub-category (separate trigger, disabled until Category is set).
  function grailedMappedPathParts(item) {
    try {
      const p = item && item.grailedCategoryPath;
      let parts = [];
      if (Array.isArray(p)) parts = p.map((s) => String(s || '').trim()).filter(Boolean);
      else if (typeof p === 'string') parts = p.split('>').map((s) => s.trim()).filter(Boolean);
      return parts.length === 3 ? parts : [];
    } catch (e) { return []; }
  }
  // Items of the panel a trigger controls. aria-controls is read fresh on every call (Radix only
  // exposes it while the panel is open, and the department/category levels re-render in place).
  function grailedPanelItems(trigger) {
    const id = trigger && trigger.getAttribute && trigger.getAttribute('aria-controls');
    const c = id ? document.getElementById(id) : null;
    if (!c) return [];
    return Array.from(c.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]'));
  }
  // Exact (normalized, whole-text) title match; returns the element only if EXACTLY ONE matches.
  function grailedExactItem(items, title) {
    const want = norm(title);
    const hits = items.filter((el) => norm(el.textContent) === want);
    return hits.length === 1 ? hits[0] : null;
  }
  async function grailedPoll(fn, timeoutMs, stepMs) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      let v = null;
      try { v = fn(); } catch (e) { v = null; }
      if (v) return v;
      if (Date.now() >= end) return null;
      await sleep(stepMs || 120);
    }
  }
  function grailedIsDisabled(el) {
    return !!(el && (el.disabled || (el.getAttribute && (el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('data-disabled')))));
  }
  // Opens a Radix trigger: trustedClick-first (synthetic fallback inside the same attempt), bounded
  // retries, and an already-expanded panel counts as open (never toggles it closed).
  async function grailedOpenPanel(trigger) {
    const isOpen = () => trigger.getAttribute('aria-expanded') === 'true';
    if (isOpen()) return true;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const usedTrusted = await trustedClick(trigger);
      if (!usedTrusted) syntheticClick(trigger);
      if (await grailedPoll(isOpen, 900, 100)) return true;
    }
    return false;
  }
  // Clicks the panel item whose text is EXACTLY `title`. The element is re-queried fresh every time
  // (Grailed recreates menuitems when the panel navigates). Synthetic click first (live-confirmed to
  // work on menuitems), verified through effectFn(); trusted click as the fallback. Returns the
  // truthiness of effectFn() -- i.e. whether the click demonstrably had its effect.
  async function grailedClickPanelItem(trigger, title, effectFn) {
    const el = await grailedPoll(() => grailedExactItem(grailedPanelItems(trigger), title), 1800, 100);
    if (!el) return false;
    syntheticClick(el);
    if (await grailedPoll(effectFn, 800, 100)) return true;
    const again = grailedExactItem(grailedPanelItems(trigger), title);
    if (!again) return !!effectFn();
    await trustedClick(again);
    return !!(await grailedPoll(effectFn, 1000, 100));
  }
  // Best-effort cleanup after a miss: step back to the department list (so the legacy picker finds
  // the panel in its normal first state) and close the panel without picking anything.
  async function grailedAbortPanel(trigger) {
    try {
      const back = document.querySelector('[aria-label="Back to departments"]');
      if (back && back.isConnected) { syntheticClick(back); await sleep(300); }
      if (trigger && trigger.isConnected && trigger.getAttribute('aria-expanded') === 'true') {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
        await sleep(300);
        if (trigger.getAttribute('aria-expanded') === 'true') { syntheticClick(trigger); await sleep(300); }
      }
    } catch (e) { /* cleanup only */ }
  }
  function grailedPersistCategoryMap(rec) {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) chrome.storage.local.set({ fasGrailedLastCategoryMap: rec });
    } catch (e) { /* diagnostic only */ }
  }
  async function pickMappedGrailedCategoryInner(parts, state) {
    const deptTitle = parts[0], catTitle = parts[1], leafTitle = parts[2];
    const deptWant = norm(deptTitle), catWant = norm(catTitle), leafWant = norm(leafTitle);
    const opener = openerByLabel('Category');
    if (!opener || opener.tagName === 'SELECT') { state.reason = 'no combined Department/Category trigger'; return; }
    const placeholderText = norm(opener.textContent);
    if (!(await grailedOpenPanel(opener))) { state.reason = 'Department/Category panel never opened'; return; }
    try {
      // Level 1: Department. If the panel is still on a department's category list, step back first.
      const deptEl = () => grailedExactItem(grailedPanelItems(opener), deptTitle);
      if (!deptEl()) {
        const back = document.querySelector('[aria-label="Back to departments"]');
        if (back) { syntheticClick(back); await grailedPoll(deptEl, 1500, 100); }
      }
      const catVisible = () => !!grailedExactItem(grailedPanelItems(opener), catTitle);
      if (!(await grailedClickPanelItem(opener, deptTitle, catVisible))) {
        state.reason = 'department "' + deptTitle + '" not found, ambiguous, or its categories never appeared';
        await grailedAbortPanel(opener);
        return;
      }
      // Level 2: Category (this click commits the combined control and closes the panel).
      const closedOrChanged = () => !opener.isConnected || opener.getAttribute('aria-expanded') !== 'true' || norm(opener.textContent) !== placeholderText;
      if (!(await grailedClickPanelItem(opener, catTitle, closedOrChanged))) {
        state.reason = 'category "' + catTitle + '" not found, ambiguous, or the click had no effect';
        await grailedAbortPanel(opener);
        return;
      }
    } catch (e) {
      state.reason = 'threw while picking Department/Category: ' + (e && e.message || e);
      await grailedAbortPanel(opener);
      return;
    }
    // Verify the combined control now shows BOTH levels. wordBoundaryHas, never indexOf --
    // "menswear" is a literal substring of "womenswear".
    await sleep(250);
    const readCombined = () => {
      if (opener.isConnected) return norm(opener.textContent);
      const el = qa('button, [role="button"], [role="combobox"]').find((b) => {
        const t = norm(b.textContent);
        return t.indexOf('/') !== -1 && wordBoundaryHas(t, deptWant) && wordBoundaryHas(t, catWant);
      });
      return el ? norm(el.textContent) : null;
    };
    const combinedText = readCombined();
    if (!combinedText || combinedText === placeholderText) {
      state.reason = 'Department/Category text unchanged after the click (not committed)';
      await grailedAbortPanel(opener);
      return;
    }
    state.shown = combinedText;
    state.result = 'partial'; // Department/Category is now committed; the legacy picker must not re-pick it.
    if (!(wordBoundaryHas(combinedText, deptWant) && wordBoundaryHas(combinedText, catWant))) {
      state.reason = 'Department/Category committed but shown text "' + combinedText + '" does not match "' + deptTitle + ' / ' + catTitle + '"';
      console.warn('[FAS Grailed] Category mapped by FindA.Sale: ' + deptTitle + ' > ' + catTitle + ' -- but the control shows "' + combinedText + '" (UNVERIFIED) -- check it before publishing.');
      return;
    }
    console.log('[FAS Grailed] Category mapped by FindA.Sale: ' + deptTitle + ' > ' + catTitle + ' (shows "' + combinedText + '")');
    // Level 3: Sub-category -- a separate trigger, disabled until Category is set.
    const subOpener = await grailedPoll(() => {
      const s = openerByLabel('Sub-category') || openerByLabel('Subcategory');
      return (s && s !== opener && s.tagName !== 'SELECT' && !grailedIsDisabled(s)) ? s : null;
    }, 3500, 200);
    if (!subOpener) { state.reason = 'Sub-category trigger not found or still disabled'; return; }
    const subPlaceholder = norm(subOpener.textContent);
    if (!(await grailedOpenPanel(subOpener))) { state.reason = 'Sub-category panel never opened'; await grailedAbortPanel(subOpener); return; }
    const subClosedOrChanged = () => !subOpener.isConnected || subOpener.getAttribute('aria-expanded') !== 'true' || norm(subOpener.textContent) !== subPlaceholder;
    if (!(await grailedClickPanelItem(subOpener, leafTitle, subClosedOrChanged))) {
      state.reason = 'sub-category "' + leafTitle + '" not found, ambiguous, or the click had no effect';
      await grailedAbortPanel(subOpener);
      return;
    }
    await sleep(250);
    let subShown = null;
    if (subOpener.isConnected) subShown = norm(subOpener.textContent);
    else {
      const el = qa('button, [role="button"], [role="combobox"]').find((b) => norm(b.textContent) === leafWant);
      subShown = el ? norm(el.textContent) : null;
    }
    if (subShown && subShown !== subPlaceholder && wordBoundaryHas(subShown, leafWant)) {
      state.shown = combinedText + ' | ' + subShown;
      state.result = 'done';
      console.log('[FAS Grailed] Category mapped and confirmed: ' + deptTitle + ' > ' + catTitle + ' > ' + leafTitle + ' (shows "' + combinedText + '" | "' + subShown + '")');
    } else {
      state.shown = combinedText + ' | ' + (subShown || '(unreadable)');
      state.reason = 'Sub-category clicked but its shown text "' + (subShown || '') + '" could not be confirmed as "' + leafTitle + '"';
      console.warn('[FAS Grailed] Category mapped by FindA.Sale: ' + parts.join(' > ') + ' -- Sub-category could not be confirmed (UNVERIFIED) -- check it before publishing.');
    }
  }
  // Returns 'done' (all three levels set and verified), 'partial' (Department/Category committed and
  // verified but Sub-category missed/unverified -- caller must NOT re-pick), or 'miss' (nothing
  // committed -- caller falls through to the legacy picker). Never throws.
  async function pickMappedGrailedCategory(item) {
    const parts = grailedMappedPathParts(item);
    if (parts.length !== 3) return 'miss';
    const state = { result: 'miss', shown: null, reason: '' };
    try {
      await pickMappedGrailedCategoryInner(parts, state);
    } catch (e) {
      state.reason = 'threw: ' + (e && e.message || e);
    }
    if (state.result !== 'done') {
      console.warn('[FAS Grailed] Mapped category "' + parts.join(' > ') + '" -> ' + state.result + (state.reason ? ' (' + state.reason + ')' : '') + (state.result === 'miss' ? ' -- falling back to the legacy picker.' : '.'));
    }
    grailedPersistCategoryMap({
      id: (item && item.grailedCategoryId) || null,
      path: parts.join(' > '),
      source: (item && item.grailedCategorySource) || null,
      result: state.result,
      shown: state.shown,
      reason: state.reason || null,
      at: new Date().toISOString(),
    });
    return state.result;
  }

  // Category: "Department / Category" is ONE combined control on the real form (see the BUG FIX
  // comment above) -- openerByLabel('Category') matches it via substring ("category" is contained
  // in "department / category") plus the nearestControlAfter fallback. Native-select-aware first
  // (see fillSelectLike comment), same click+optionElByText fallback otherwise. FindA.Sale's
  // item.category is a flat, potentially multi-segment string with no reliable 1:1 mapping to
  // Grailed's own category depth -- tries the full string first, then progressively shorter
  // trailing segments (most-specific-first) if that doesn't match anything, same spirit as the
  // Mercari segmented picker but simpler since Grailed's picker structure is still unconfirmed.
  // BUG FIX 2026-08-20 (S-EXT-BATCH-12, Patrick-confirmed real-world mapping + live-Chrome-
  // verified against the real picker): FindA.Sale's clean `ebayCategoryName` ("Tracksuits & Sets")
  // shares no word with Grailed's own Category bucket ("Tops") or Sub-category ("Sweatshirts &
  // Hoodies") -- no amount of text-similarity scoring bridges that gap, because it isn't a text
  // problem, it's a taxonomy problem. Patrick browsed real Grailed tracksuit listings and confirmed
  // where they're actually filed; verified live that "Sweatshirts & Hoodies" is a genuine
  // Sub-category option under Menswear/Tops (queried the real open panel, not assumed). This is a
  // manually-curated, append-only table of CONFIRMED real mappings (never a guess) for exactly the
  // cases where clean-name scoring alone can't find the right leaf. Key is the normalized clean
  // category name (`item.category`, e.g. "Tracksuits & Sets" post S-EXT-BATCH-12); value is the
  // Category-level bucket and, optionally, the Sub-category leaf. Add more rows here as they're
  // confirmed -- do not extend this with guesses.
  const GRAILED_CATEGORY_OVERRIDES = {
    'tracksuits & sets': { category: 'Tops', subCategory: 'Sweatshirts & Hoodies' },
    // BUG FIX 2026-09-04 (findasale-dev, BUG MODE dispatch, live-Chrome-confirmed): "T-Shirts" is
    // FindA.Sale's clean leaf category name for this garment type, but it does not text-match any
    // of Grailed's real level-1 Category options (Tops/Bottoms/Outerwear/Footwear/Tailoring/
    // Accessories under either department -- confirmed live via console: "tried \"menswear\" ->
    // categories seen=[...]" and "tried \"womenswear\" -> categories seen=[...]" both logged with
    // no MATCHED line for either). "T-Shirts" is really a Grailed SUB-category under the "Tops"
    // Category bucket (confirmed live this session: "Short Sleeve T-Shirts" is a real menuitem
    // under both Menswear/Tops and Womenswear/Tops). Without this override, Category stayed
    // completely blank (not even a wrong guess) and Designer/Size both cascaded into failure since
    // they're gated on Category being set first.
    't-shirts': { category: 'Tops', subCategory: 'Short Sleeve T-Shirts' },
  };
  // categoryText: FindA.Sale's clean leaf category name (post S-EXT-BATCH-12, e.g. "Tracksuits &
  // Sets") -- tried directly against Category/Sub-category options and against
  // GRAILED_CATEGORY_OVERRIDES. breadcrumbText: the original full eBay-taxonomy breadcrumb (e.g.
  // "Clothing, Shoes & Accessories:men:men's Clothing:activewear:tracksuits & Sets") -- Grailed is
  // the only one of the four platforms with a gender-level Department field (Menswear/Womenswear),
  // and that signal ("men"/"women") only exists in the breadcrumb, never in the clean leaf name
  // alone, so this file specifically still needs both fields where the other three content scripts
  // (S-EXT-BATCH-12) only need the clean `category` value.
  async function pickCategory(categoryText, breadcrumbText, item) {
    // Mapped-first (2026-10-05): when the backend supplied an exact Grailed path, drive the picker by
    // exact title. 'done' = fully set and verified. 'partial' = Department/Category already committed
    // and verified but Sub-category missed -- do NOT re-run the legacy picker against a committed
    // control; report not-ok so the organizer finishes it. 'miss' = nothing committed, legacy runs.
    if (item && grailedMappedPathParts(item).length) {
      let mapped = 'miss';
      try { mapped = await pickMappedGrailedCategory(item); } catch (e) { mapped = 'miss'; console.warn('[FAS Grailed] Mapped category path threw (' + (e && e.message || e) + ') -- falling back to the legacy picker.'); }
      if (mapped === 'done') return { ok: true, departmentGuess: null };
      if (mapped === 'partial') return { ok: false, departmentGuess: null };
    }
    if (!categoryText) return { ok: false, departmentGuess: null };
    const opener = openerByLabel('Category');
    if (!opener) return { ok: false, departmentGuess: null };
    if (opener.tagName === 'SELECT') {
      const segments = (breadcrumbText || categoryText).split(':').map((s) => s.trim()).filter(Boolean);
      const candidates = [categoryText, ...segments.slice().reverse()];
      for (const candidate of candidates) {
        const opt = Array.from(opener.options).find((o) => norm(o.textContent) === norm(candidate) || norm(o.textContent).indexOf(norm(candidate)) !== -1);
        if (opt) { opener.value = opt.value; opener.dispatchEvent(new Event('change', { bubbles: true })); return { ok: true, departmentGuess: null }; }
      }
      console.warn('[FAS Grailed] Category "' + categoryText + '" -- no option matched the native select (UNVERIFIED taxonomy) -- left for the organizer to choose.');
      return { ok: false, departmentGuess: null };
    }
    // BUG FIX 2026-08-19 (S-EXT-BATCH-4, P0, live-Chrome-confirmed): the old version searched every
    // level of the picker for the whole, un-split categoryText -- confirmed live that the real
    // "Department / Category" trigger opens a Radix menu showing ONLY "Menswear"/"Womenswear"
    // (role="menuitem") at first; clicking one updates the SAME panel in place to show that
    // department's top-level categories (e.g. Tops/Bottoms/Outerwear/Footwear/Tailoring/Accessories,
    // also role="menuitem"), and clicking one of those closes the dropdown with both levels set
    // (confirmed live: button text became "Menswear / Tops"). Segment categoryText and score each
    // level's options against progressively-consumed segments (mirrors fas-mercari.js/fas-vinted.js's
    // identical segmented-scoring approach) instead of blindly re-searching for the whole string at
    // every level.
    const segments = (breadcrumbText || categoryText).split(':').map((s) => s.trim()).filter(Boolean);
    const levelQueries = segments.length ? segments : [categoryText];
    // BUG FIX 2026-08-20 (S-EXT-BATCH-10, P0, live-Chrome-confirmed crash): placeholderText is read
    // much further down (the `committed` check) but was never actually declared anywhere in this
    // function -- a plain ReferenceError, confirmed live via Patrick's real test ("Something went
    // wrong filling this listing (placeholderText is not defined)"). Must be captured HERE, before
    // the picker opens and its displayed text changes, so the committed-check has the real
    // before-value to compare against.
    const placeholderText = norm(opener.textContent);
    // BUG FIX 2026-08-25 round 13 (live-confirmed, not a guess -- direct DOM query against Patrick's
    // real tab after a failed run): console showed "override-check: pickedAny=false" and "no level
    // matched in the picker" even for "Tracksuits & Sets", which HAS a real GRAILED_CATEGORY_OVERRIDES
    // entry that should have applied. Root cause: the level-0 loop below (`if (aria-expanded ===
    // 'false') break`) was breaking on its VERY FIRST iteration, before ever building an `items` list
    // or trying a single match, because the plain `syntheticClick(opener)` below never actually opened
    // this Radix menu -- aria-expanded stayed 'false'. This is the exact same class of bug already
    // found and fixed for the Designer field earlier this session (direct event.isTrusted
    // instrumentation proved synthetic clicks can't reliably open Grailed's Radix panels) -- Category's
    // own Department/Category trigger needed the identical trustedClick()-first + bounded-retry
    // treatment, which it never got. Mirrors fillDesigner's retry loop below.
    let opened = false;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const usedTrusted = await trustedClick(opener);
      if (!usedTrusted) syntheticClick(opener);
      await sleep(450);
      if (opener.getAttribute && opener.getAttribute('aria-expanded') === 'true') { opened = true; break; }
      console.warn('[FAS Grailed] Category/Department picker did not open on attempt ' + attempt + '/4 (' + (usedTrusted ? 'trusted' : 'synthetic') + ' click) -- retrying.');
    }
    if (!opened) {
      console.warn('[FAS Grailed] Category "' + categoryText + '" -- the Department/Category picker never opened after 4 attempts (UNVERIFIED interaction) -- left for the organizer to choose.');
      return { ok: false, departmentGuess: null };
    }
    let pickedAny = false;
    // BUG FIX 2026-09-04 (findasale-dev, BUG MODE dispatch): tracks whether the department
    // (Menswear/Womenswear) below was resolved via the "no gender signal in the source data"
    // guess-fallback (as opposed to a genuine confident match at level 0) -- see the two set-sites
    // below and pickCategory's own header comment above for the full incident writeup. Propagated
    // up through run() to showReviewOverlay() so the organizer sees a specific, highlighted warning
    // instead of this being buried in a console.warn nobody is watching.
    let departmentGuess = null;
    // BUG FIX 2026-08-20 (S-EXT-BATCH-8, P0, live-Chrome-confirmed via Patrick's real re-test): TWO
    // stacked problems, both confirmed live against the real failing item ("Clothing, Shoes &
    // Accessories:men:men's Clothing:activewear:tracksuits & Sets", a tracksuit):
    // (1) The old version queried `levelQueries[queryIdx]` in strict left-to-right order, assuming
    //     FindA.Sale's segment 0 always corresponds to Grailed's picker level 0. Live-confirmed
    //     wrong: level 0 of Grailed's picker is Menswear/Womenswear (gender), but segment 0 is
    //     "Clothing, Shoes & Accessories" -- FindA.Sale's eBay-style TOP-LEVEL UMBRELLA segment,
    //     present on every single clothing item regardless of type, with zero relation to gender or
    //     garment type. It never matched level 0, the loop broke immediately, and segment 1 ("men",
    //     the segment that actually WOULD match) never even got tried.
    // (2) Fixing (1) by trying every remaining segment at each level surfaced a WORSE, second bug:
    //     "Clothing, Shoes & Accessories" happens to share the whole word "accessories" with one of
    //     Grailed's real level-1 leaf options (Tops/Bottoms/Outerwear/Footwear/Tailoring/
    //     Accessories) -- a coincidental collision that made the picker land on "Accessories" for a
    //     TRACKSUIT. Live-confirmed via screenshot: "Menswear / Accessories" got set. A wrong
    //     category silently filled in is worse than an empty one -- it looks correct at a glance and
    //     an organizer has no reason to double-check it.
    // Root fix for both: FindA.Sale's segment 0 is ALWAYS this same generic eBay-taxonomy umbrella
    // for anything clothing-related (confirmed by inspecting the real category string) and Grailed
    // is fashion-only, so that segment can never correspond to a real Grailed leaf -- it is dropped
    // entirely from the candidate pool for Grailed's picker specifically, whenever more than one
    // segment exists. The whole-categoryText fallback (tried at each level if no segment matched)
    // is ALSO removed -- it re-introduces the exact same collision risk (the full string still
    // contains "accessories"), and per this file's own "never fabricate/guess a value" spirit, a
    // level that has no real segment match should stay unset rather than risk a wrong pick.
    // BUG FIX 2026-09-04 (findasale-dev, BUG MODE dispatch, live-Chrome-confirmed via Patrick's
    // real re-test of THIS fix's own item): the `levelQueries.length > 1 ? slice(1) : levelQueries`
    // condition above only dropped the umbrella when it was accompanied by at least one other
    // breadcrumb segment. Live-confirmed this item's breadcrumbText is JUST the bare umbrella
    // ("Clothing, Shoes & Accessories", a single segment, no gender/subcategory chain at all --
    // categoryText carries the real leaf "T-Shirts" separately) -- levelQueries.length was 1, the
    // umbrella was NOT dropped, and it went straight into `remaining` alongside "T-Shirts" pushed
    // below. Console-confirmed the exact failure this reintroduces: "menswear" MATCHED
    // "accessories" for segment "Clothing, Shoes & Accessories" -- the identical collision this
    // whole block exists to prevent, just reached through the single-segment path instead of the
    // multi-segment path already covered above. Fix: filter the umbrella phrase out by VALUE,
    // not by array position/length, so it's excluded from `remaining` regardless of how many
    // other segments are present -- the categoryText push immediately below still adds the real
    // leaf ("T-Shirts") as a candidate either way.
    const GRAILED_GENERIC_UMBRELLA_SEGMENTS = ['clothing, shoes & accessories'];
    let remaining = levelQueries
      .filter((seg) => !GRAILED_GENERIC_UMBRELLA_SEGMENTS.includes(norm(seg)))
      .map((seg, i) => ({ seg, i }));
    // Always ALSO offer the clean leaf category name as a candidate -- once Department (level 0)
    // is resolved from the breadcrumb, the clean name is very often the actual best match for
    // Category (level 1) itself (e.g. a clean "Hoodies" would directly match a Grailed "Hoodies"
    // bucket if one existed), so it's added to the pool rather than only tried as a last resort.
    if (categoryText && !remaining.some((r) => norm(r.seg) === norm(categoryText))) {
      remaining.push({ seg: categoryText, i: remaining.length });
    }
    for (let level = 0; level < 4; level++) {
      await sleep(300);
      if (opener.getAttribute && opener.getAttribute('aria-expanded') === 'false') break; // menu auto-closed -- fully resolved
      const contentId = opener.getAttribute && opener.getAttribute('aria-controls');
      const content = contentId ? document.getElementById(contentId) : null;
      const items = content
        ? Array.from(content.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]'))
        : qa('[role="menuitem"], [role="menuitemradio"], [role="option"]').filter((el) => el.offsetParent !== null);
      if (!items.length) break;
      let best = null, bestScoreForLevel = -1, bestRemainingIdx = -1;
      for (let r = 0; r < remaining.length; r++) {
        const candidate = bestScoringOption(items, remaining[r].seg);
        if (!candidate) continue;
        // Re-score the winning candidate against THIS segment specifically so segments compete fairly
        // against each other for this level (bestScoringOption already returns the top pick for one
        // query; comparing across queries needs its own pass). Uses the SAME scoreMatch() helper
        // bestScoringOption itself uses -- see that function's comment for why a separately hand-
        // rolled formula here caused a real regression during this fix.
        const score = scoreMatch(norm(candidate.textContent), norm(remaining[r].seg));
        if (score !== null && score > bestScoreForLevel) { bestScoreForLevel = score; best = candidate; bestRemainingIdx = r; }
      }
      if (!best && level === 0) {
        // BUG FIX 2026-08-24 (Patrick-reported live console log: "no level matched in the picker" on
        // the SAME tracksuit item this whole file's Category logic was built around, AFTER the
        // separate extensionController.ts fix that made categoryText/breadcrumbText the clean leaf
        // name -- confirmed this is a DIFFERENT, deeper bug: FindA.Sale has no stored signal for
        // Grailed's Department (Menswear/Womenswear) at all -- confirmed via schema.prisma, there is
        // only a flat `category` and a leaf-only `ebayCategoryName`/`ebayCategoryId`, never a full
        // gendered breadcrumb -- so level 0 here almost never has a real segment to match, and the
        // plain `break` below left Category (and everything gated on it -- Designer, Size) completely
        // unset for any item without an explicit gender word in its text, even when the real category
        // one level down (e.g. "Tracksuits & Sets") is perfectly resolvable once SOME department is
        // picked. Live-confirmed via Chrome DevTools against the real picker (2026-08-24): Grailed
        // exposes a genuine, reversible "Back to departments" button (aria-label="Back to
        // departments") inside this SAME panel -- clicking a department re-renders this panel in
        // place to show that department's own top-level categories (same aria-controls id the whole
        // time, confirmed live), and the back button cleanly returns it to the Menswear/Womenswear
        // list with no other observed side effect. Speculatively try each department in turn, keep
        // whichever one actually resolves a real remaining segment, and back out to try the next one
        // if it doesn't -- instead of guessing blind or abandoning the field entirely.
        // BUG FIX 2026-08-24 round 2 (Patrick-reported live console log AFTER the fix above shipped:
        // "defaulted to 'menswear'... full Department/Category combo never committed" -- the default
        // never actually took). Root-caused live via Chrome DevTools against the real picker: Grailed
        // tears down and RECREATES the department menuitem elements every time the panel navigates
        // (Menswear -> its categories -> Back to departments) -- confirmed live: a `items[0]` reference
        // captured before that round-trip has `isConnected === false` afterward, so a later
        // syntheticClick(items[0]) on it dispatches events into thin air and does nothing (panel stayed
        // open, opener text never changed). The ORIGINAL `items` array (captured once, above, before
        // this level-0 branch ever navigates anywhere) goes stale the moment ANY department is tried and
        // backed out of -- it can never safely be reused for a second click, whether that's the next
        // department in the loop or the final default. Fixed by re-querying the department list fresh
        // from the live DOM (by the same stable contentId) immediately before every single click in this
        // block, never reusing a captured element across a navigation boundary.
        function queryDeptItems() {
          const c = contentId ? document.getElementById(contentId) : null;
          return c ? Array.from(c.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]')) : [];
        }
        console.log('[FAS Grailed DIAG] level0: no direct match; departments seen=' + JSON.stringify(items.map((i) => i.textContent.trim())) + ' remaining segments=' + JSON.stringify(remaining.map((r) => r.seg)));
        let resolvedDept = false;
        for (let d = 0; d < items.length; d++) {
          const freshDeptItems = queryDeptItems();
          const deptItem = freshDeptItems[d];
          if (!deptItem) { console.log('[FAS Grailed DIAG] level0: no fresh deptItem at index ' + d + ' -- bailing'); break; }
          const deptLabel = norm(deptItem.textContent);
          syntheticClick(deptItem);
          await sleep(350);
          const deptItems = queryDeptItems();
          console.log('[FAS Grailed DIAG] level0: tried "' + deptLabel + '" -> categories seen=' + JSON.stringify(deptItems.map((i) => i.textContent.trim())));
          let deptBest = null, deptBestScore = -1, deptBestIdx = -1;
          for (let r = 0; r < remaining.length; r++) {
            const candidate = bestScoringOption(deptItems, remaining[r].seg);
            if (!candidate) continue;
            const score = scoreMatch(norm(candidate.textContent), norm(remaining[r].seg));
            if (score !== null && score > deptBestScore) { deptBestScore = score; deptBest = candidate; deptBestIdx = r; }
          }
          if (deptBest) {
            console.log('[FAS Grailed DIAG] level0: "' + deptLabel + '" MATCHED "' + norm(deptBest.textContent) + '" for segment "' + remaining[deptBestIdx].seg + '"');
            console.warn('[FAS Grailed] Category "' + categoryText + '" -- no department/gender signal in the source data; tried "' + deptLabel + '" and it resolved a real match for "' + remaining[deptBestIdx].seg + '" -- kept this department (UNVERIFIED gender guess -- please confirm this is correct before publishing).');
            departmentGuess = deptLabel;
            syntheticClick(deptBest);
            pickedAny = true;
            remaining.splice(deptBestIdx, 1);
            await sleep(350);
            resolvedDept = true;
            break;
          }
          const backBtn = document.querySelector('[aria-label="Back to departments"]');
          if (backBtn) { backBtn.click(); await sleep(300); }
        }
        if (resolvedDept) continue; // aria-expanded check at the top of the next iteration will end the loop once Grailed auto-closes the combo
        // Neither department resolved a real match -- default to the first so Designer/Size can still
        // unlock, but say so loudly rather than silently leaving everything blank. Re-query fresh (see
        // comment above -- the last "Back to departments" click left the panel on the department list,
        // but the ORIGINAL `items` references are stale/detached by now).
        const finalDeptItems = queryDeptItems();
        if (finalDeptItems.length) {
          const finalLabel = norm(finalDeptItems[0].textContent);
          syntheticClick(finalDeptItems[0]);
          pickedAny = true;
          await sleep(350);
          console.log('[FAS Grailed DIAG] level0: defaulted to "' + finalLabel + '" -- opener text now="' + norm(opener.textContent) + '" ariaExpanded=' + opener.getAttribute('aria-expanded'));
          console.warn('[FAS Grailed] Category "' + categoryText + '" -- no department signal in the source data and neither department resolved a real category match -- defaulted to "' + finalLabel + '" as a guess (UNVERIFIED) -- please confirm Category/Designer/Size before publishing.');
          departmentGuess = finalLabel;
        } else {
          console.log('[FAS Grailed DIAG] level0: no fresh department items at all for the final default -- picker likely closed/changed unexpectedly.');
        }
        break;
      }
      if (!best) break; // no remaining segment is a real match for this level -- stop rather than guess
      syntheticClick(best);
      pickedAny = true;
      if (bestRemainingIdx !== -1) remaining.splice(bestRemainingIdx, 1);
      await sleep(350);
    }
    // BUG FIX 2026-08-20 (S-EXT-BATCH-12): if Department resolved but Category (level 1) never
    // found a real text match, check the confirmed-mapping table before giving up -- this is the
    // ONLY place GRAILED_CATEGORY_OVERRIDES is consulted, and only as a fallback after real
    // scoring already had its shot. Re-queries the currently-open panel (still open -- nothing
    // closed it, since the normal loop only breaks on a miss, it never dismisses anything) rather
    // than assuming stale items are still valid.
    // BUG FIX 2026-08-20 (S-EXT-BATCH-12 follow-up, live-Chrome-confirmed, Patrick's re-test):
    // this override lookup used to key ONLY on an exact `norm(categoryText) === ` match against
    // GRAILED_CATEGORY_OVERRIDES. That's correct once the backend sends the clean leaf name
    // ("Tracksuits & Sets") as `categoryText`, but the backend change that makes that true
    // (extensionController.ts preferring `ebayCategoryName`) ships on its own deploy, separate
    // from this file's reload -- confirmed live: Patrick reloaded the extension and re-tested
    // BEFORE that backend deploy had gone out (it was stuck, see the Railway WAITING investigation
    // this session), so `categoryText` was still the full raw breadcrumb
    // ("Clothing, Shoes & Accessories:men:men's Clothing:activewear:tracksuits & Sets"), which
    // never equals the override key "tracksuits & sets" -- the override silently never fired, and
    // Grailed's Category was left uncommitted exactly like before this fix existed. Rather than
    // make this file's correctness depend on backend/extension deploy ordering, the lookup now
    // also matches when an override key is CONTAINED in the raw categoryText/breadcrumbText (a
    // breadcrumb ending in ":tracksuits & Sets" contains the key "tracksuits & sets" as a
    // substring) -- works whether the backend has shipped the clean name yet or not.
    function findCategoryOverride(rawCategoryText, rawBreadcrumbText) {
      const hay = norm(rawCategoryText) + ' | ' + norm(rawBreadcrumbText || '');
      if (GRAILED_CATEGORY_OVERRIDES[norm(rawCategoryText)]) return GRAILED_CATEGORY_OVERRIDES[norm(rawCategoryText)];
      for (const key in GRAILED_CATEGORY_OVERRIDES) {
        if (hay.indexOf(key) !== -1) return GRAILED_CATEGORY_OVERRIDES[key];
      }
      return null;
    }
    let overrideSubCategory = null;
    console.log('[FAS Grailed DIAG] override-check: pickedAny=' + pickedAny + ' openerText="' + norm(opener.textContent) + '" placeholderText="' + placeholderText + '"');
    if (pickedAny && norm(opener.textContent) === placeholderText) {
      const override = findCategoryOverride(categoryText, breadcrumbText);
      console.log('[FAS Grailed DIAG] override lookup for "' + categoryText + '" -> ' + JSON.stringify(override));
      if (override) {
        const contentId = opener.getAttribute && opener.getAttribute('aria-controls');
        const content = contentId ? document.getElementById(contentId) : null;
        const items = content
          ? Array.from(content.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]'))
          : qa('[role="menuitem"], [role="menuitemradio"], [role="option"]').filter((el) => el.offsetParent !== null);
        console.log('[FAS Grailed DIAG] override-panel items=' + JSON.stringify(items.map((i) => i.textContent.trim())));
        const opt = items.find((el) => norm(el.textContent) === norm(override.category));
        if (opt) {
          syntheticClick(opt);
          await sleep(350);
          overrideSubCategory = override.subCategory || null;
          console.warn('[FAS Grailed] Category "' + categoryText + '" -- no text match at the Category level; used the confirmed mapping to "' + override.category + '" instead (see GRAILED_CATEGORY_OVERRIDES).');
        } else {
          console.log('[FAS Grailed DIAG] override target "' + override.category + '" not found among current panel items -- override could not apply.');
        }
      }
    }
    const queryIdx = levelQueries.length - remaining.length; // segments actually consumed, for Sub-category below
    // BUG FIX 2026-08-20 (S-EXT-BATCH-8, P1, live-Chrome-confirmed): `pickedAny` only means "we
    // clicked something at some level" -- it does NOT mean Grailed actually committed a final value.
    // Grailed's Department/Category is a single 2-level combo that only updates its own button text
    // once BOTH levels are resolved (confirmed live: clicking only level 0 -- e.g. Menswear -- with
    // no confident level-1 match left the button still showing the "Department / Category"
    // placeholder, even though pickedAny was already true from the level-0 click). Trusting
    // pickedAny alone would have suppressed the "no match" warning below for a field that is, from
    // the organizer's perspective, still completely empty. Check Grailed's own ground truth instead:
    // did the opener's visible text actually change from the placeholder it started with?
    const committed = pickedAny && norm(opener.textContent) !== placeholderText && norm(opener.textContent).length > 0;
    if (!committed) {
      console.warn('[FAS Grailed] Category "' + categoryText + '" -- ' + (pickedAny ? 'a department was matched but the full Department/Category combo never committed' : 'no level matched in the picker') + ' (UNVERIFIED taxonomy) -- left for the organizer to choose.');
      return { ok: false, departmentGuess: null };
    }
    // Sub-category is a SEPARATE trigger, gated on Category being set first (confirmed live: it was
    // disabled/placeholder before Category resolved, then enabled). Best-effort: only attempt if the
    // organizer's category string had a segment beyond what the two-level Department/Category picker
    // above likely consumed.
    if (queryIdx < levelQueries.length) {
      const subOpener = openerByLabel('Sub-category') || openerByLabel('Subcategory');
      if (subOpener) {
        syntheticClick(subOpener);
        await sleep(450);
        const contentId = subOpener.getAttribute && subOpener.getAttribute('aria-controls');
        const content = contentId ? document.getElementById(contentId) : null;
        const items = content ? Array.from(content.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]')) : [];
        const subQuery = overrideSubCategory || levelQueries[levelQueries.length - 1];
        const subOpt = items.length ? (bestScoringOption(items, subQuery) || bestScoringOption(items, categoryText)) : null;
        if (subOpt) {
          syntheticClick(subOpt);
          await sleep(300);
        } else {
          console.warn('[FAS Grailed] Sub-category "' + subQuery + '" -- no option matched (UNVERIFIED taxonomy) -- left for the organizer to choose.');
        }
      }
    }
    return { ok: pickedAny, departmentGuess };
  }

  // Size: now routed through the shared fillSelectLike (BUG FIX 2026-08-19, S-EXT-BATCH-2) --
  // falls back to a plain text field only if neither a native select nor a combobox opener is
  // found for the label, matching the original intent of this function.
  // BUG FIX 2026-08-20 (S-EXT-BATCH round 2, P0, live-Chrome-confirmed): live-confirmed this
  // round that Grailed's real option lists don't contain our raw values at all -- Size options
  // read "US M / EU 48-50 / 2" (no bare "Medium" anywhere), and Color options are a fixed 15-word
  // list (Black/White/Gray/Brown/Beige/Yellow/Red/Orange/Pink/Purple/Blue/Green/Multi/Silver/Gold
  // -- no "Neon"). Same class of vocabulary-mismatch bug already fixed on fas-vinted.js this
  // session -- same remedy: remap a common non-Grailed word to the real option's dominant token
  // BEFORE scoring, so it resolves to something real instead of silently failing.
  const GRAILED_SIZE_ABBREVIATIONS = {
    'x-small': 'XXS', 'xsmall': 'XXS', 'xxs': 'XXS',
    small: 'S', s: 'S',
    medium: 'M', m: 'M',
    large: 'L', l: 'L',
    'x-large': 'XL', 'xlarge': 'XL', 'xl': 'XL',
    'xx-large': 'XXL', 'xxlarge': 'XXL', 'xxl': 'XXL',
  };
  const GRAILED_COLOR_SYNONYMS = {
    neon: 'Yellow', tan: 'Beige', maroon: 'Red', olive: 'Green', ivory: 'White',
    teal: 'Blue', charcoal: 'Gray', grey: 'Gray', rust: 'Orange', lavender: 'Purple',
    magenta: 'Pink', indigo: 'Blue', navy: 'Blue', cream: 'White',
    multicolor: 'Multi', multicolour: 'Multi', transparent: 'White',
  };
  function fillSize(value) {
    const resolved = GRAILED_SIZE_ABBREVIATIONS[norm(value)] || value;
    return fillSizeInner(resolved);
  }
  // BUG FIX 2026-08-23 (main-session live-Chrome investigation against a real logged-in Grailed
  // sell form, artifactmi@gmail.com): live-confirmed the fallback this replaced was actively
  // dangerous, not just a weaker path. When fillSelectLike('Size', value) fails (its real-world
  // trigger case: Size's own dropdown trigger is still `disabled` because Category never fully
  // committed -- a documented, non-rare failure mode elsewhere in this file), the old fallback
  // called fieldByLabel('Size') and wrote whatever it found via setNativeValue. Live-confirmed
  // fieldByLabel/nearestControlAfter's ancestor-walk, given the label text "Size" against
  // Grailed's real disabled "Select Size (Select category first)" placeholder span, does NOT stay
  // within that field's own row -- it walks up 3 ancestor levels and across sibling elements and
  // lands on a COMPLETELY UNRELATED control: the Item Name/title `<input>` several sections down
  // the page. The old fallback would have silently overwritten the organizer's Item Name with the
  // size value (e.g. "US M / EU 48-50 / 2") and reported SUCCESS (tryFill's own warning never
  // fires), corrupting a different, already-filled field instead of just failing this one honestly.
  // Removed rather than patched narrower -- per this file's own report-don't-guess standard, a
  // genuine miss should surface as "selector not found, skipped" (tryFill's existing warning),
  // not silently corrupt whatever nearestControlAfter happens to wander into.
  async function fillSizeInner(value) {
    return fillSelectLike('Size', value);
  }

  // BUG FIX 2026-08-21 (S-EXT-BATCH, P1, live-Chrome-confirmed field exists + real option list
  // read directly off the page): "Select a Style" is a real Radix dropdown under "Describe your
  // listing's style" -- confirmed live options (read off the actual open panel, not guessed): None,
  // Luxury, Vintage, Avant-Garde, Streetwear, Workwear, Gorpcore, Sportswear, Basics, Western.
  // FindA.Sale's Item model has NO dedicated style field (confirmed against schema.prisma -- grepped
  // for "style", zero matches), so this infers a style from signals the item DOES carry: brand
  // (matched against real, well-known houses/labels associated with each style tag) and
  // category/title/description keywords. Each rule below is a real-world association, not a random
  // guess -- e.g. Carhartt/Dickies are workwear houses, Arc'teryx/Patagonia/TNF are gorpcore/technical
  // outdoor houses, Supreme/Bape/Stussy/Palace/Kith are streetwear houses. Per this file's own
  // no-fabrication standard (see Measurements/Designer comments above): if NO real signal matches,
  // this returns Grailed's own "None" option rather than guessing a specific style with no support --
  // "None" is a legitimate, Grailed-provided answer (not invented), so the field is still always
  // filled with something real, never silently skipped.
  const STYLE_BRAND_MAP = {
    // Avant-garde houses checked BEFORE the broader luxury list -- more specific and accurate for
    // these particular names than the generic "Luxury" bucket would be.
    'rick owens': 'Avant-Garde', 'yohji yamamoto': 'Avant-Garde', 'comme des garcons': 'Avant-Garde',
    "comme des garçons": 'Avant-Garde', 'maison margiela': 'Avant-Garde',
    'chanel': 'Luxury', 'dior': 'Luxury', 'gucci': 'Luxury', 'prada': 'Luxury',
    'louis vuitton': 'Luxury', 'saint laurent': 'Luxury', 'balenciaga': 'Luxury',
    'bottega veneta': 'Luxury', 'celine': 'Luxury',
    'supreme': 'Streetwear', 'bape': 'Streetwear', 'stussy': 'Streetwear', 'palace': 'Streetwear',
    'kith': 'Streetwear', 'off-white': 'Streetwear', 'vetements': 'Streetwear',
    'chrome hearts': 'Streetwear',
    "arc'teryx": 'Gorpcore', 'arcteryx': 'Gorpcore', 'the north face': 'Gorpcore',
    'north face': 'Gorpcore', 'patagonia': 'Gorpcore', 'salomon': 'Gorpcore',
    'carhartt': 'Workwear', 'dickies': 'Workwear',
  };
  const STYLE_KEYWORD_RULES = [
    // Order matters -- first match wins. Checked against normalized title + description + category.
    { style: 'Vintage', re: /\bvintage\b|\by2k\b|\bretro\b|\b(70s|80s|90s)\b/ },
    { style: 'Western', re: /\bwestern\b|\bcowboy\b|\bcowgirl\b|\brodeo\b/ },
    { style: 'Gorpcore', re: /\bgorpcore\b|\btechnical\b|\boutdoor\b|\bhiking\b/ },
    { style: 'Workwear', re: /\bworkwear\b|\bwork jacket\b|\bchore coat\b/ },
    { style: 'Streetwear', re: /\bstreetwear\b|\bhoodie\b|\bsweatshirt\b|\bgraphic tee\b/ },
    { style: 'Sportswear', re: /\bactivewear\b|\btracksuit\b|\bathletic\b|\bsweatpants\b|\bjersey\b|\bperformance\b|\bgym\b/ },
  ];
  function inferGrailedStyle(item) {
    const brand = norm(item.brand || '');
    if (STYLE_BRAND_MAP[brand]) return STYLE_BRAND_MAP[brand];
    const hay = norm([item.title, item.description, item.category].filter(Boolean).join(' '));
    for (const rule of STYLE_KEYWORD_RULES) {
      if (rule.re.test(hay)) return rule.style;
    }
    return 'None'; // Grailed's own explicit "no particular style" option -- never a fabricated guess.
  }

  // BUG FIX 2026-08-21 (S-EXT-BATCH, P1, live-Chrome-confirmed field exists): "Where was your item
  // made?" / "Provide the country of origin for this product for customs" is a real, plain free-text
  // input (confirmed live: `input[placeholder="Country name"]`, no autocomplete/suggestion list --
  // unlike Designer, typing a value just sets it directly). UNLIKE Style above, this is a factual
  // customs-relevant claim about a SPECIFIC physical item, not a subjective marketing tag -- there is
  // no statistically-defensible "most common" default the way Material's "Cotton" fallback is
  // (manufacturing origin varies enormously per brand/era with no useful prior, and a wrong customs
  // declaration is a real accuracy/compliance problem, not just a UX one). FindA.Sale's Item model
  // has no country-of-origin field today (confirmed against schema.prisma -- zero matches). This
  // function is written to actually fill the field the moment real per-item data exists (checks a
  // couple of plausible future field names defensively) -- it is NOT hardcoded to skip forever, only
  // to skip honestly when there is genuinely nothing to fill it with, exactly like this file's
  // existing Measurements policy.
  function fillCountryOfOrigin(item) {
    const value = item.countryOfOrigin || item.madeInCountry || item.originCountry || null;
    if (!value) return 'no_data';
    const el = document.querySelector('input[placeholder="Country name"]') || fieldByLabel('Country name');
    if (!el) return 'field_missing';
    el.focus();
    setNativeValue(el, String(value));
    return 'filled';
  }

  // *** UNVERIFIED -- HIGH PRIORITY to confirm live (see file header). Commonly-cited wording,
  // not confirmed against any primary Grailed source. ***
  // BUG FIX 2026-09-01 (findasale-dev, BUG MODE dispatch -- confirmed-from-code, not a guessed
  // selector): Item.condition is a fixed enum -- schema.prisma:1153, "NEW | USED | REFURBISHED |
  // PARTS_OR_REPAIR" -- not free text. norm() only collapses whitespace (see norm()'s own
  // definition above); it does NOT strip underscores, so the real raw value "PARTS_OR_REPAIR"
  // normalizes to the literal string "parts_or_repair", which contains none of "poor" / "damaged" /
  // "used" / "fair" as a substring ("repair" is not "fair") and matched NONE of the free-text
  // patterns below -- it silently fell through to the 'Gently Used' default, mislabeling a
  // for-parts/broken item as good condition on a real listing. Checked first now, against the
  // literal enum values, before the pre-existing free-text heuristics (kept below, unchanged, as a
  // defensive fallback for any pre-formatted/legacy condition string that isn't the raw enum).
  // Mirrors fas-content.js's own NEW/USED/REFURBISHED/PARTS_OR_REPAIR -> platform-condition map
  // (same schema enum, same worst-to-best 4-tier shape: PARTS_OR_REPAIR is that platform's worst
  // tier too) for consistency across this extension's platform files.
  function mapGrailedCondition(condition) {
    const c = norm(condition);
    if (!c) return 'Gently Used';
    switch (c) {
      case 'new': return 'New/Never Worn';
      case 'refurbished': return 'Gently Used';
      case 'used': return 'Used';
      case 'parts_or_repair': return 'Very Worn';
    }
    if (/^new$|brand new|nwt|never worn|new,/.test(c)) return 'New/Never Worn';
    if (/very worn|poor|heavily used|damaged|parts.or.repair|for parts|not working/.test(c)) return 'Very Worn';
    if (/used|fair/.test(c) && !/gently/.test(c)) return 'Used';
    return 'Gently Used';
  }

  function photoInput() {
    return document.querySelector('input[type="file"][accept*="image"]') || document.querySelector('input[type="file"]');
  }
  async function injectPhotos(urls) {
    if (!urls || !urls.length) return false;
    let resp;
    try { resp = await chrome.runtime.sendMessage({ type: 'fetchPhotos', urls: urls.slice(0, 16) }); } catch (e) { return false; }
    if (!resp || !resp.ok || !resp.dataUrls || !resp.dataUrls.length) return false;
    const input = photoInput();
    if (!input) return false;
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
    return true;
  }

  function looksLikeListingForm() {
    return !!(fieldByLabel('Title') || fieldByLabel('Designer') || fieldByLabel('Brand') || photoInput());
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


  // BUG FIX 2026-08-24 (Patrick-directed, live-screenshot-reported on fas-vinted.js -- applied here
  // too for consistency, same underlying UX gap on this platform's manual-review path): scrolls
  // Grailed's real "List item" button into view the moment the review overlay appears, so the one
  // action the organizer must take by hand (when auto-publish is off, or the Designer field wasn't
  // confirmed) is actually visible instead of buried below the fold. Reuses the same button finder
  // findGrailedPublishButton() already used by the auto-publish path -- one definition, two callers.
  function scrollToGrailedPublishButton() {
    const btn = findGrailedPublishButton();
    if (btn) btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function showReviewOverlay(item, index, total, photosOk, intlShipping, designerUnconfirmed, countryOriginStatus, publishBlocked, departmentGuessLabel) {
    const more = (index + 1) < total;
    T.step('Waiting for you to review and click Publish', publishBlocked ? 'Some fields (category, designer or size) could not be set automatically, so auto-publish was skipped. Fix them, click Publish yourself, then press "I posted".' : 'Auto-publish is off for this item. Check every field, click Publish yourself, then press "I posted".', { photosOk: !!photosOk, publishBlocked: !!publishBlocked, designerUnconfirmed: !!designerUnconfirmed });
    scrollToGrailedPublishButton();
    // International shipping status line (BUG FIX 2026-08-19, S-EXT-BATCH, P1) -- see
    // disableInternationalShipping()'s comment. Three cases: regions found and turned off (safe,
    // still worth a one-line confirmation), regions found but none were on to begin with (safe,
    // no action needed), or the section wasn't found at all (loud warning -- Grailed's $50/region
    // placeholder may still be live).
    let intlLine = '';
    if (intlShipping && intlShipping.anyFound && intlShipping.anyDisabled) {
      intlLine = '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Turned off Grailed\'s international shipping regions (was defaulting to a $50/region placeholder) -- enable manually with your own rate if you want to ship internationally.</div>';
    } else if (intlShipping && !intlShipping.anyFound) {
      intlLine = '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Couldn\'t find Grailed\'s international shipping section (UNVERIFIED selector) -- check it before publishing; it may default to a $50/region charge.</div>';
    }
    // BUG FIX 2026-08-21 (S-EXT-BATCH, P1): honest, specific line for Country of Origin -- see
    // fillCountryOfOrigin's own comment for why this is never auto-filled with a guess today.
    let countryLine = '';
    if (countryOriginStatus === 'no_data') {
      countryLine = '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Country of Origin was left blank -- FindA.Sale doesn\'t track where this item was made yet, and this extension won\'t guess a customs claim. Add it yourself if you know it.</div>';
    } else if (countryOriginStatus === 'field_missing') {
      countryLine = '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Country of Origin field not found (UNVERIFIED selector) -- set it manually before publishing.</div>';
    }
    // BUG FIX 2026-09-04 (findasale-dev, BUG MODE dispatch): see run()'s comment above the
    // pickCategory() call site for the full incident writeup. This item had no explicit
    // gender/department word in its title or description, so the department shown in Grailed's
    // own Department/Category picker was an UNVERIFIED guess, not a confirmed match -- gets the
    // same specific, highlighted treatment as designerUnconfirmed/countryLine below instead of
    // being buried in the generic "UNVERIFIED guesses" line further down, which an organizer can
    // (and did, this session) skim past.
    let departmentGuessLine = '';
    if (departmentGuessLabel) {
      departmentGuessLine = '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">This item has no explicit gender/department signal in its title or description -- guessed <b>' + escapeHtml(departmentGuessLabel) + '</b> for Grailed\'s Department. Check the top-level Menswear/Womenswear picker before publishing; change it if wrong.</div>';
    }
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Filled <b>' + escapeHtml(item.title) + '</b> as best we could.</div>' +
      // BUG FIX 2026-09-01 (findasale-dev, BUG MODE dispatch): dropped the stale "Market tier"
      // mention -- that concept was removed from this file on 2026-08-19 (S-EXT-BATCH-2, see
      // pickCategory's own comment above) once live DOM evidence confirmed Grailed's real form has
      // no separate Market-tier field at all; this overlay text was never updated to match and was
      // telling the organizer to double-check a field that doesn't exist on the page they're
      // looking at. Added "style" instead -- Style is a real field this file fills with a heuristic
      // guess (see inferGrailedStyle's own comment), so it belongs in this same "please double
      // check" list.
      '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Review every field &mdash; category/style/size/condition are all UNVERIFIED guesses (condition especially, see the code comment). ' +
      '<b>Measurements were left blank</b> &mdash; Grailed listings perform much better with them, add them yourself before publishing. Then click Grailed\'s own <b>List item</b> yourself.</div>' +
      intlLine +
      countryLine +
      departmentGuessLine +
      (!photosOk ? '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Photos may not have attached -- add them on this screen.</div>' : '') +
      (designerUnconfirmed ? '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Designer was typed in but not confirmed -- click the correct suggestion in that field before publishing.</div>' : '') +
      (publishBlocked && !designerUnconfirmed ? '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Category, Designer, and/or Size could not be set automatically on this item -- Grailed will block submission until you fill these in yourself. Check for red-bordered required fields before publishing.</div>' : '') +
      button('fas-gr-next', more ? 'I posted — next item &#9654;' : 'I posted — done', true) +
      button('fas-gr-close', 'Close', false) +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
    const next = document.getElementById('fas-gr-next');
    // 1.0.90: one press only. A double click used to send two reopenGrailedTab requests, which opened two new tabs that both
    // auto-published the next item. The worker also ignores a repeat request from this (old) tab.
    let grNextHandled = false;
    if (next) next.onclick = async () => {
      if (grNextHandled) return;
      grNextHandled = true;
      next.disabled = true;
      T.step('Recording this listing as posted in FindA.Sale', 'You confirmed you posted it, so FindA.Sale marks the item as listed on Grailed.');
      try {
        const mlRes = await chrome.runtime.sendMessage({ type: 'markListed', itemId: item.id, ...(await fasListingRef('GRAILED', 0)), platform: 'GRAILED' });
        if (mlRes && mlRes.ok === false) T.warn('mark_listed_failed', 'Backend did not accept markListed', { res: mlRes }); else T.ok('Backend markListed accepted', { res: mlRes && { ok: mlRes.ok } });
      } catch (e) { T.warn('mark_listed_error', 'markListed message failed: ' + ((e && e.message) || e)); }
      try { await chrome.runtime.sendMessage({ type: 'advanceGrailedQueue', itemId: item.id }); } catch (e) { T.warn('queue_advance_failed', 'advanceGrailedQueue failed: ' + ((e && e.message) || e)); }
      T.end('Posted on Grailed (manual): ' + item.title);
      if (more) {
      // BUG FIX 2026-08-19 (S-EXT-BATCH, P0): ask background.js for a genuinely fresh tab
      // instead of an in-page location.href reassignment -- see background.js's
      // 'reopenGrailedTab' handler comment for why. Closes this tab; the fresh one picks up
      // the (already-advanced) queue on its own start().
      try { await chrome.runtime.sendMessage({ type: 'reopenGrailedTab' }); } catch (e) {}
    } else { bar && bar.remove(); }
    };
    closeBtnHandler();
  }

  // FEATURE 2026-08-22 (S-EXT-AUTOPUBLISH-POLICY): auto-publish support -- see file header.
  // BUG FIX 2026-08-24 round 9 (Patrick: "stop guessing period!!!" -- root-caused with direct live
  // evidence, not another guess): live-confirmed via `Array.from(document.querySelectorAll('button'))`
  // against Patrick's real page that Grailed's actual publish button text is "Publish", not "List
  // item" -- the old selector never matched ANYTHING, so publishBtn was always null and
  // doGrailedAutoPublish() silently fell back to the manual-review overlay on every single run,
  // regardless of whether autoPublish was on or Designer was confirmed. Both of those gates were
  // working correctly the whole time; this was the actual, sole blocker. Matches on exact text
  // "publish" OR "list item" (kept as a fallback in case Grailed's copy differs by category/account
  // state -- never confirmed on more than one real listing this session).
  function findGrailedPublishButton() {
    return qa('button').find((b) => {
      const t = norm(b.textContent);
      return t === 'publish' || t === 'list item';
    });
  }

  // Confirms a real publish by polling for the listing form to disappear -- no live-confirmed
  // success marker exists yet (CODE-ONLY/UNTESTED, file header), same conservative signal
  // fas-craigslist.js/fas-poshmark.js/fas-mercari.js use for their own publish confirmation.
  // 1.0.90: the form disappearing is not proof (an error page, a login wall or a navigation away also remove it). A publish is
  // confirmed only by a positive signal: the tab is on the new listing's own page (/listings/<id>) on two polls in a row, or the
  // listing reference can be captured from the page.
  function grOnListingPage() { return /^\/listings\/\d+/.test(location.pathname || ''); }
  async function waitForGrailedPublishConfirmation(maxWaitMs) {
    const start = Date.now();
    let seen = 0;
    while (Date.now() - start < maxWaitMs) {
      if (grOnListingPage()) { seen++; if (seen >= 2) return true; } else seen = 0;
      if (!looksLikeListingForm()) {
        const ref = await fasListingRef('GRAILED', 0);
        if (ref && (ref.remoteListingId || ref.remoteListingUrl)) return true;
      }
      await sleep(400);
    }
    return false;
  }
  // 1.0.90: signs that a Publish click started a submission (the button is gone, disabled or busy, or a spinner is showing).
  function grPublishSubmitting(btn) {
    try {
      const b = btn && btn.isConnected ? btn : findGrailedPublishButton();
      if (!b) return true;
      if (b.disabled || b.getAttribute('aria-disabled') === 'true' || b.getAttribute('aria-busy') === 'true') return true;
      if (b.querySelector('[role="progressbar"], svg[class*="spin" i], [class*="spinner" i], [class*="loading" i]')) return true;
      return !!document.querySelector('[role="progressbar"]');
    } catch (e) { return true; }
  }

  async function doGrailedAutoPublish(item, index, total, photosOk, intlShipping, countryOriginStatus) {
    let publishBtn = findGrailedPublishButton();
    if (!publishBtn) {
      // BUG FIX 2026-08-24 round 9: this fallback used to be completely silent -- no console
      // output at all -- which is exactly why the "Publish" vs "List item" text mismatch went
      // undiagnosed through several rounds of investigating Designer/autoPublish instead. Now
      // loud, so a future selector drift shows up immediately instead of masquerading as a
      // Designer/autoPublish-gate problem again.
      console.warn('[FAS Grailed] Auto-publish is on but the "Publish"/"List item" button could not be found on this page (UNVERIFIED selector) -- falling back to manual review. If Grailed has changed this button\'s label, that selector needs updating.');
      T.warn('publish_button_not_found', 'Publish button not found on the page; falling back to manual review');
      showReviewOverlay(item, index, total, photosOk, intlShipping, false, countryOriginStatus);
      return;
    }
    T.step('Clicking Grailed\'s Publish button', 'Everything required was filled, so the listing is published for you (one click, then a wait for Grailed to start saving it).');
    overlay('<b>FindA.Sale</b> - publishing <b>' + escapeHtml(item.title) + '</b>...');
    await humanPause(500, 900);
    // BUG FIX 2026-08-25 round 15 (Patrick: "figure out exactly how to click that button... stop
    // assuming"). Round 10's single trustedClick()-then-syntheticClick() attempt, with no retry and
    // no per-attempt verification, is the same shape of bug already found and fixed on Designer and
    // Category (both needed a bounded retry loop that actually checks for a real effect before
    // declaring success) -- Publish never got the same treatment. Retries up to 3 times, checking
    // for an observable state change (phone-verification modal appears, OR the listing form itself
    // disappears -- either one proves the click genuinely reached Grailed) before falling through to
    // the next attempt. trustedClick() itself (see its own comment above) now also scrolls the
    // button into view and logs its real failure reason, so if every attempt still fails, the
    // console will show exactly why instead of a silent dead end.
    // 1.0.90 (duplicate-listing fix): click ONCE, then wait up to ~8 s for the submission to show. Re-clicking 900 ms later
    // whenever the form was still mounted created two or three live listings on a slow create request. A retry happens only when
    // nothing at all happened: the button is still there, enabled and not busy, no spinner, the form is still up, no phone prompt.
    let publishRegistered = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (!(await trustedClick(publishBtn))) syntheticClick(publishBtn);
      let submitting = false;
      const pollEnd = Date.now() + 8000;
      while (Date.now() < pollEnd) {
        await sleep(300);
        if (looksLikePhoneVerification() || grOnListingPage() || !looksLikeListingForm()) { publishRegistered = true; break; }
        if (grPublishSubmitting(publishBtn)) submitting = true;
      }
      if (publishRegistered) break;
      if (submitting) {
        // The click started a submission that has not finished: never click again; the confirmation wait below decides.
        publishRegistered = true;
        break;
      }
      console.warn('[FAS Grailed] Publish click attempt ' + attempt + '/2 showed no submission at all (button enabled, no spinner, form still present) -- clicking once more.');
      // Re-find the button fresh -- if Grailed re-rendered anything, a stale `publishBtn` reference could be detached.
      const freshBtn = findGrailedPublishButton();
      if (freshBtn) publishBtn = freshBtn;
    }
    if (!publishRegistered) {
      T.problem({ code: 'grailed_publish_no_effect', title: 'Publish did not seem to work', what: 'Publish was clicked but the page never changed (no phone prompt, form still showing).', why: 'Grailed may be blocking submission on a missing required field, or the button label/behaviour changed.', next: 'Check this listing on Grailed before assuming it posted. It was NOT marked as listed in FindA.Sale.' });
      T.end('Stopped: Publish had no visible effect');
      overlayWarn('Clicked <b>Publish</b> but never saw a change on the page (UNVERIFIED -- no phone-verification prompt, no form change) -- please check this listing on Grailed yourself before assuming it posted, and check the browser console for the exact reason each click attempt failed.' + button('fas-gr-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    if (looksLikePhoneVerification()) {
      T.problem({ code: 'grailed_phone_verification', title: 'Grailed needs your phone verified', what: 'Grailed is asking you to verify your phone number before it accepts listings.', why: 'This is a one-time Grailed account requirement; FindA.Sale cannot and should not do it for you.', next: 'Verify your phone on Grailed, then click Publish yourself. It was NOT marked as listed in FindA.Sale.' });
      T.end('Stopped: Grailed phone verification');
      overlayWarn('Grailed needs you to verify your phone number before it will accept this listing -- this is a one-time Grailed account requirement, not something FindA.Sale can or should do for you. Verify your phone on Grailed, then click <b>Publish</b> yourself for this listing (and future ones should auto-publish normally once this is done).' + button('fas-gr-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    T.step('Confirming Grailed accepted the listing', 'Waiting up to 20 seconds for Grailed to show the published listing.');
    const published = await waitForGrailedPublishConfirmation(20000);
    if (!published) {
      if (looksLikePhoneVerification()) {
        T.problem({ code: 'grailed_phone_verification', title: 'Grailed needs your phone verified', what: 'Grailed is asking you to verify your phone number before it accepts listings.', why: 'This is a one-time Grailed account requirement; FindA.Sale cannot and should not do it for you.', next: 'Verify your phone on Grailed, then click Publish yourself. It was NOT marked as listed in FindA.Sale.' });
        T.end('Stopped: Grailed phone verification');
        overlayWarn('Grailed needs you to verify your phone number before it will accept this listing -- this is a one-time Grailed account requirement, not something FindA.Sale can or should do for you. Verify your phone on Grailed, then click <b>Publish</b> yourself for this listing.' + button('fas-gr-close', 'Close', false));
        closeBtnHandler();
        return;
      }
      T.problem({ code: 'grailed_publish_unconfirmed', title: 'Could not confirm the listing went live', what: 'Publish was clicked but Grailed never showed a confirmation.', why: 'The confirmation signal may have changed, or Grailed rejected the listing silently.', next: 'Check this listing on Grailed yourself. It was NOT marked as listed in FindA.Sale, so re-run it only if it is not live.' });
      T.end('Stopped: publish not confirmed');
      overlayWarn('Clicked <b>List item</b> but couldn\'t confirm it went through (UNVERIFIED selector/confirmation signal) -- please check this listing on Grailed yourself before assuming it posted.' + button('fas-gr-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    T.ok('Grailed confirmed the listing is live');
    T.step('Recording this listing as posted in FindA.Sale', 'Marks the item as listed on Grailed so it is not posted twice and stays in sync.');
    try {
      const mlRes = await chrome.runtime.sendMessage({ type: 'markListed', itemId: item.id, ...(await fasListingRef('GRAILED', 3000)), platform: 'GRAILED' });
      if (mlRes && mlRes.ok === false) T.warn('mark_listed_failed', 'Backend did not accept markListed', { res: mlRes }); else T.ok('Backend markListed accepted', { res: mlRes && { ok: mlRes.ok } });
    } catch (e) { T.warn('mark_listed_error', 'markListed message failed: ' + ((e && e.message) || e)); }
    try { await chrome.runtime.sendMessage({ type: 'advanceGrailedQueue', itemId: item.id }); } catch (e) { T.warn('queue_advance_failed', 'advanceGrailedQueue failed: ' + ((e && e.message) || e)); }
    T.end('Published on Grailed: ' + item.title);
    const more = (index + 1) < total;
    // BUG FIX 2026-08-28 (S-EXT-AUTOPUBLISH-STALL-FLEET, same root cause as fas-poshmark.js's and
    // fas-mercari.js's identical fixes shipped same session): auto-publish must not wait on a
    // manual click to continue. Uses reopenGrailedTab (NOT location.href) -- see background.js's
    // handler comment for why an in-page reassignment doesn't reliably reset Grailed's SPA state.
    if (more) {
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Published <b>' + escapeHtml(item.title) + '</b>.</div>' +
        '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Auto-publish is on -- moving to the next item...</div>' +
        '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
      await humanPause(600, 1200);
      try { await chrome.runtime.sendMessage({ type: 'reopenGrailedTab' }); } catch (e) {}
      return;
    }
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Published <b>' + escapeHtml(item.title) + '</b>.</div>' +
      button('fas-gr-close', 'Close', false) +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
    closeBtnHandler();
  }

  function showDesignerNotFoundOverlay(item, index, total, designerValue) {
    const more = (index + 1) < total;
    T.problem({ code: 'grailed_designer_not_found', title: 'Designer not on Grailed', what: 'The designer "' + designerValue + '" is not on Grailed\'s curated designer list.', why: 'Grailed only accepts designers from its own list, and FindA.Sale cannot add one.', next: 'This item is skipped and not marked as listed. List it by hand or ask Grailed to add the designer.' });
    overlay('<b>FindA.Sale</b><div style="margin-top:6px;font-size:13px;color:#ffcf7a">Designer <b>' + escapeHtml(designerValue) +
      '</b> not found on Grailed\'s curated designer list -- list this item manually, or file a request with Grailed to add it. FindA.Sale can\'t add a new designer for you, so this item was skipped.</div>' +
      button('fas-gr-skip', more ? 'Skip — next item &#9654;' : 'Skip — done', true) +
      button('fas-gr-close', 'Close', false) +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
    const skip = document.getElementById('fas-gr-skip');
    if (skip) skip.onclick = async () => {
      // Never marks the item listed -- it genuinely was not posted. Just advances the local
      // queue so the organizer can move on to the next item.
      try { await chrome.runtime.sendMessage({ type: 'advanceGrailedQueue', itemId: item.id }); } catch (e) {}
      if (more) {
      // BUG FIX 2026-08-19 (S-EXT-BATCH, P0): ask background.js for a genuinely fresh tab
      // instead of an in-page location.href reassignment -- see background.js's
      // 'reopenGrailedTab' handler comment for why. Closes this tab; the fresh one picks up
      // the (already-advanced) queue on its own start().
      try { await chrome.runtime.sendMessage({ type: 'reopenGrailedTab' }); } catch (e) {}
    } else { bar && bar.remove(); }
    };
    closeBtnHandler();
  }

  // International shipping-regions step (BUG FIX 2026-08-19, S-EXT-BATCH, P1). Grailed defaults
  // ALL regions (Canada/UK/Europe/Asia/Australia-NZ/Other) to ENABLED with a $50/region placeholder
  // price -- every listing pushed here was silently offering international shipping at an
  // arbitrary made-up rate unless the organizer caught and fixed it manually. This step was
  // entirely missing before (the script stopped after Price/photos). No incumbent crosslister
  // fills Grailed's per-region grid either -- Crosslist (the most mature Grailed-specific tool)
  // collapses it to ONE flat worldwide price field instead (docs.crosslist.com/getting-started/
  // shipping-profiles/grailed, confirmed 2026-08-19). FindA.Sale carries no per-item
  // international/worldwide shipping rate today, so the safe default is DISABLE every
  // international region rather than leave Grailed's $50 placeholder live -- never silently
  // charge a buyer a rate nobody configured. Best-effort selectors (UNVERIFIED, like the rest of
  // this file) -- finds each region's toggle by its visible label text and clicks it off if found
  // still on; a genuinely missing selector is loudly flagged rather than assumed handled.
  const INTERNATIONAL_REGION_LABELS = [
    'Canada', 'United Kingdom', 'UK', 'Europe', 'Asia', 'Australia', 'Australia/NZ',
    // 'Australia / NZ' (spaces around the slash) confirmed live 2026-08-20 as Grailed's actual
    // real label text -- the no-space 'Australia/NZ' variant above never matched it.
    'Australia / NZ', 'Australia & New Zealand', 'Other', 'Rest of World', 'Worldwide',
  ];
  // BUG FIX 2026-08-20 (S-EXT-BATCH round 2, P0, live-Chrome-confirmed): the wait-then-scan fix
  // from round 1 was based on a WRONG diagnosis -- live-confirmed this round that the page was
  // fully loaded (readyState:complete) and fieldByLabel/openerByLabel STILL returned null for
  // every region label, no timing involved at all. Root cause: each region's label (e.g. "Asia")
  // is a bare <p> with no <label> wrapper and no aria-label, and its real checkbox
  // (name="shipping.asia.enabled") sits TWO ancestor <div> levels up, inside a <div> whose own
  // text content includes the multi-line description ("Set a shipping cost and purchase your own
  // label...") -- openerByLabel's <80-char text-length guard rejects that ancestor as a candidate,
  // and fieldByLabel only ever scans real <label> elements. Neither helper's assumptions match
  // this DOM shape at all. Fixed by finding the label text as a plain leaf node directly, then
  // walking up a bounded number of ancestors for the first one containing an
  // input[type="checkbox"] -- confirmed live this finds shipping.asia.enabled etc. correctly.
  function findRegionToggle(labelText) {
    const want = norm(labelText);
    const leaf = qa('*').find((el) => el.children.length === 0 && norm(el.textContent) === want && el.offsetParent !== null);
    if (!leaf) return null;
    let node = leaf;
    for (let i = 0; i < 5 && node; i++) {
      // 1.0.90: only an ancestor holding exactly ONE checkbox belongs to this region (a wider ancestor holds the US toggle too).
      const cbs = node.querySelectorAll ? node.querySelectorAll('input[type="checkbox"]') : [];
      if (cbs.length === 1) return grIsDomesticToggle(cbs[0]) ? null : cbs[0];
      if (cbs.length > 1) return null;
      node = node.parentElement;
    }
    return null;
  }
  // 1.0.90: Grailed names each region's checkbox shipping.<region>.enabled (live: shipping.asia.enabled). Those are used directly,
  // never the domestic (US) one; the label search above is only the fallback when no such names exist.
  function grIsDomesticToggle(cb) {
    return /^shipping\.(us|usa|united_?states|domestic|continental_?us)\.enabled$/i.test(String((cb && cb.name) || ''));
  }
  function grRegionToggleNames() {
    return qa('input[type="checkbox"][name^="shipping."][name$=".enabled"]').filter((cb) => !grIsDomesticToggle(cb)).map((cb) => cb.name);
  }
  function grToggleByName(name) {
    return qa('input[type="checkbox"]').find((cb) => cb.name === name) || null;
  }
  async function disableInternationalShipping() {
    let anyFound = false;
    let anyDisabled = false;
    let anyConfirmedOff = true;
    const byName = grRegionToggleNames();
    const targets = byName.length ? byName.map((n) => ({ key: n, find: () => grToggleByName(n) })) : INTERNATIONAL_REGION_LABELS.map((l) => ({ key: l, find: () => findRegionToggle(l) }));
    for (const target of targets) {
      const label = target.key;
      const findToggle = target.find;
      const toggle = findToggle();
      if (!toggle) continue;
      anyFound = true;
      const readOn = () => toggle.checked;
      if (!readOn()) continue; // already off -- nothing to do
      toggle.click(); // real click, so it fires whatever change handler Grailed's own form expects
      anyDisabled = true;
      await sleep(200);
      // Confirm the click actually flipped state -- re-query fresh, retry once before giving up.
      const toggleFresh = findToggle() || toggle;
      if (toggleFresh.checked) {
        toggleFresh.click();
        await sleep(200);
        const toggleFresh2 = findToggle() || toggleFresh;
        if (toggleFresh2.checked) anyConfirmedOff = false;
      }
    }
    if (!anyFound) {
      console.warn('[FAS Grailed] International shipping-regions section not found (UNVERIFIED selector) -- if this listing defaults to international shipping at Grailed\'s own placeholder rate, disable it manually before publishing.');
    } else if (anyDisabled && !anyConfirmedOff) {
      console.warn('[FAS Grailed] International shipping toggles were clicked but at least one did not confirm as OFF -- check the shipping section before publishing; it may still default to a $50/region charge.');
    }
    return { anyFound, anyDisabled, anyConfirmedOff };
  }

  // BUG FIX 2026-08-20 (S-EXT-BATCH, P0, Patrick-directed): computes a real Smart Pricing floor
  // price instead of leaving Grailed's own Floor Price field blank. Prefers the organizer's own
  // configured item-level minimum (item.bestOfferMinimumAmt, dollars) exactly like Facebook's
  // Best Offer minimum already does (fas-content.js ~line 524); when that's not set, falls back
  // to the organizer's own defaultBestOfferDeclinePct (schema.prisma default 25 -- "accept offers
  // down to X% off") applied against this item's price, same business meaning as "the lowest
  // price this organizer would actually accept". Clamped to a sane range: never below $1, never
  // at or above the listing price itself (Grailed's own field would reject a floor >= price).
  async function fillSmartPricingFloor(item) {
    if (item.price == null || !isFinite(Number(item.price))) return false;
    const price = Number(item.price);
    let floor;
    // BUG FIX 2026-08-23 (S-EXT-MERCARI-BATCH-5, P0, DB-confirmed, mirrored here for consistency
    // with fas-mercari.js's identical fix): Round 4's priority order put item.bestOfferMinimumAmt
    // FIRST on the assumption it was "a deliberate, explicit per-item override" -- that assumption
    // was wrong and never verified against real data. A live DB query on the actual test item
    // (Bored Ape Yacht Club Adidas Tracksuit) showed bestOfferMinimumAmt ($168.74) and
    // bestOfferAutoAcceptAmt ($202.49) were BOTH set, and
    // packages/frontend/pages/organizer/edit-item/[id].tsx confirms why: that page's save handler
    // computes BOTH fields together from two percentage inputs on the same form -- they are sibling
    // outputs of one save action, not independent "override vs default" signals, so
    // bestOfferMinimumAmt was essentially ALWAYS present whenever bestOfferAutoAcceptAmt was,
    // permanently shadowing Patrick's explicit instruction ("Auto Accept amount should be the
    // default"). bestOfferAutoAcceptAmt now checked first, as directed. bestOfferMinimumAmt kept
    // as the next fallback (not removed) because packages/frontend/components/PostSaleEbayPanel.tsx
    // CAN set it independently, so it's still a real signal when it's the only one present.
    if (item.bestOfferAutoAcceptAmt != null && isFinite(Number(item.bestOfferAutoAcceptAmt))) {
      floor = Number(item.bestOfferAutoAcceptAmt);
    } else if (item.bestOfferMinimumAmt != null && isFinite(Number(item.bestOfferMinimumAmt))) {
      floor = Number(item.bestOfferMinimumAmt);
    } else {
      const declinePct = (item.defaultBestOfferDeclinePct != null && isFinite(Number(item.defaultBestOfferDeclinePct)))
        ? Number(item.defaultBestOfferDeclinePct) : 25; // schema.prisma's own suggested default
      floor = price * (1 - declinePct / 100);
    }
    floor = Math.max(1, Math.min(floor, price - 0.01));
    // BUG FIX 2026-08-20 (S-EXT-BATCH round 2, P0, live-Chrome-confirmed): live-confirmed this
    // filled as "16874" for a real $225 item with a computed $168.74 floor -- Grailed's Floor
    // Price input re-interprets whatever digits are typed as a raw digit stream (the same behavior
    // the working Price field already avoids by only ever sending whole-dollar strings, confirmed
    // by reading fillListing()'s own Price call a few lines below: String(Math.round(Number(v)))),
    // so a decimal point in the typed string gets silently stripped and the digits are reflowed
    // as if $1.6874 had somehow become $16,874 cents-first. Rounding to a WHOLE DOLLAR before
    // filling -- mirroring the exact pattern already proven safe on the Price field -- avoids this
    // entirely. Floor prices don't need cent precision anyway.
    // BUG FIX 2026-09-05 (findasale-dev, BUG MODE dispatch, live-Chrome-confirmed via Patrick's
    // real re-test screenshot): Math.round() here rounds UP as often as down, and Grailed enforces
    // its OWN floor-price ceiling as a strict less-than against the real underlying value, not the
    // rounded one -- live-confirmed on this exact item: bestOfferAutoAcceptAmt = $103.50,
    // Math.round(103.50) = 104, Grailed rejected it with "Floor price must be below $104" (i.e.
    // Grailed's real comparison is against the un-rounded $103.50, which 104 fails). A "floor"
    // value rounding UP past its own true minimum is backwards regardless of Grailed's specific
    // validation -- Math.floor() is both semantically correct for a floor price and avoids this
    // exact rejection, since it can only ever land at or below the real computed value.
    floor = Math.floor(floor);
    const el = document.querySelector('input[name="smartPricing.minimumPrice"]')
      || document.querySelector('input[placeholder="Floor Price (USD)"]')
      || fieldByLabel('Floor Price');
    if (!el) {
      console.warn('[FAS Grailed] Smart Pricing floor price field not found (UNVERIFIED selector) -- if Smart Pricing is on, set a floor price manually before publishing.');
      return false;
    }
    el.focus();
    setNativeValue(el, String(floor));
    await sleep(150);
    return true;
  }

  async function fillListing(item) {
    overlay('<b>FindA.Sale</b> - filling the Grailed listing form...');
    T.step('Filling in the listing details', 'Name, description, colour, size, condition, style and price go in first.');
    // BUG FIX 2026-08-19 (S-EXT-BATCH-2, P1): live-confirmed real field label is "Item Name", not
    // "Title" -- fieldByLabel('Title') alone matched nothing on Patrick's real test. Tries both;
    // "Title" first in case a different Grailed page variant still uses it, "Item Name" as the
    // confirmed real fallback.
    // BUG FIX 2026-08-20 (S-EXT-BATCH-8, P0, live-Chrome-confirmed via Patrick's real re-test after
    // a genuine extension reload -- this is the actual reason Item Name has NEVER filled on Grailed,
    // across every round since it was first "fixed"): `fillText(...) || fillText(...)` looks like a
    // normal boolean fallback, but fillText is `async` -- calling it returns a PROMISE, and a Promise
    // object is always truthy regardless of what it eventually resolves to. `||` short-circuits on
    // that truthy Promise and NEVER calls the second fillText at all. Since 'Title' genuinely doesn't
    // exist as a label on Grailed's real form (only 'Item Name' does), this meant tryFill's fillFn
    // always resolved to `false` and Item Name was silently skipped every single time. Fixed by
    // actually awaiting each attempt before falling back.
    // BUG FIX 2026-08-20 (S-EXT-BATCH, P0): pass the value through truncateGrailedTitle so
    // Grailed's 60-char cap is respected -- see the helper's own comment for the live-confirmed
    // root cause. tryFill's fillFn receives the ALREADY-truncated value (v below), so fillText
    // never sees the raw over-length title at all.
    await tryFill('Title', truncateGrailedTitle(item.title), async (v) => (await fillText('Title', v)) || (await fillText('Item Name', v)));
    await tryFill('Description', item.description, (v) => fillText('Description', v));
    try { if (self.FAS_QTY) self.FAS_QTY.fillQuantity(item); } catch (e) { /* kits: best-effort Quantity field, never blocks */ }
    // pickMarketTier() call removed (BUG FIX 2026-08-19, S-EXT-BATCH-2) -- see pickCategory's own
    // comment above; there is no separate Market-tier field on the real form to fill.
    // Category is now picked BEFORE fillDesigner() in run() -- see BUG FIX 2026-08-19
    // (S-EXT-BATCH-7) comment there. Not called again here to avoid double-clicking the
    // picker a second time.
    // 2026-08-18: color/size now exist on Item and flow through getExtensionItems ->
    // popup.js's queue map. tryFill's own guard still skips silently on unset items.
    // BUG FIX 2026-08-19 (S-EXT-BATCH-2, P1): Color and Condition are both real dropdowns
    // ("Select a Color" / "Item Condition") -- routed through fillSelectLike instead of fillText,
    // which was typing free text into a picker that can't accept it.
    await tryFill('Color', item.color, (v) => fillSelectLike('Color', GRAILED_COLOR_SYNONYMS[norm(v)] || v));
    await tryFill('Size', item.size, (v) => fillSize(v));
    // Measurements deliberately NEVER filled -- see file header. No call to any measurements
    // field exists in this function on purpose.
    const conditionLabel = (window.__FAS_COND__ && window.__FAS_COND__.platformValue('grailed', item)) || mapGrailedCondition(item.condition);
    await tryFill('Condition', conditionLabel, (v) => fillSelectLike('Condition', v));
    // BUG FIX 2026-08-21 (S-EXT-BATCH, P1): Style -- see inferGrailedStyle's own comment for the
    // real brand/keyword signals used and why an unmatched item still gets Grailed's own "None"
    // rather than being left unset.
    await tryFill('Style', inferGrailedStyle(item), (v) => fillSelectLike('Style', v));
    // Country of Origin -- see fillCountryOfOrigin's own comment for why this deliberately does NOT
    // fabricate a value the way Style's "None" fallback does; countryOriginStatus is threaded to
    // showReviewOverlay so the organizer sees an honest, specific reason (not a generic skip notice)
    // when there's genuinely no source data for it yet.
    const countryOriginStatus = fillCountryOfOrigin(item);
    if (item.price != null && isFinite(Number(item.price))) {
      await tryFill('Price', item.price, (v) => fillText('Price', String(Math.max(1, Math.round(Number(v))))));
    }
    // Offers (negotiation) toggle deliberately left at Grailed's own default -- never touched.
    // BUG FIX 2026-08-20 (S-EXT-BATCH, P0, Patrick-directed): Grailed defaults Smart Pricing ON
    // for every new listing (confirmed live: smartPricing.enabled checkbox checked:true) with its
    // Floor Price field left blank -- this extension never touched either. Patrick's explicit
    // direction: source the floor price the same real way Facebook's Best Offer minimum already
    // is (fas-content.js's Offer-minimum logic), not a blank field or a silently-disabled toggle.
    // Never disables Smart Pricing here -- that's Grailed's own default and not this extension's
    // call to override; it only ensures a real number backs it when it's on.
    // BUG FIX 2026-09-04 (findasale-dev, BUG MODE dispatch): this was the ONE call in fillListing()
    // not routed through tryFill()'s own try/catch -- every other field silently skips-and-warns on
    // failure; this one, uniquely, could crash the entire run() (see the top-level "Something went
    // wrong filling this listing (Illegal invocation)" modal Patrick hit) and abort every field that
    // would have been filled after it. Wrapped to match the same skip-and-warn behavior as
    // everything else in this function.
    try {
      T.step('Setting the Smart Pricing floor price', 'Grailed\'s Smart Pricing lowers prices automatically; the floor stops it going below the minimum you chose.');
      const floorOk = await fillSmartPricingFloor(item);
      if (floorOk === false) T.warn('floor_not_set', 'Smart Pricing floor was not set (no price/offer data or field not found); check it before publishing'); else T.ok('Smart Pricing floor handled');
    } catch (e) {
      console.warn('[FAS Grailed] Smart Pricing floor price -- error while filling, skipped:', e && e.message);
      T.error('floor_error', 'Smart Pricing floor threw: ' + ((e && e.message) || e));
    }
    T.step('Turning off international shipping', 'Grailed defaults every overseas region to a made-up $50 rate; it is switched off unless you set your own rate.');
    const intlShipping = await disableInternationalShipping();
    if (intlShipping && intlShipping.anyFound) T.ok('International shipping checked', { disabled: !!intlShipping.anyDisabled }); else T.warn('intl_shipping_not_found', 'International shipping section not found; Grailed may still default to $50 per region');
    await humanPause(400, 800);
    T.step('Uploading photos', 'Photos are added last on Grailed so the form is already filled when they land.', { photoCount: (item.photoUrls || []).length });
    const photosOk = await injectPhotos(item.photoUrls);
    if (photosOk) T.ok('Photos handed to the Grailed uploader'); else T.warn('photos_not_attached', 'Photos could not be attached (none on the item, download failed, or no upload box found); add them by hand');
    return { photosOk, intlShipping, countryOriginStatus };
  }

  async function run(item, index, total, autoPublish) {
    // BUG FIX 2026-08-19 (S-EXT-BATCH-5, P0): was two separate immediate checks (interstitial,
    // then listing-form) -- see waitForFormReady()'s comment (fas-mercari.js) for the live-
    // confirmed SPA-hydration race this pattern is vulnerable to on every one of these 4 files.
    // Merged into a single poll: waits for either signal to become true instead of judging the
    // page's state from a single snapshot taken right as the content script loads.
    T.step('Waiting for the Grailed listing form to load', 'Grailed builds the page in the browser, so the fields appear a few seconds after the page opens.');
    const formState = await waitForFormReady(8000);
    if (formState === 'ready') T.ok('Listing form is ready');
    if (formState === 'interstitial') {
      T.problem({ code: 'grailed_challenge', title: 'Grailed wants you to verify something', what: 'Grailed is showing a verification or security screen instead of the listing form.', why: 'FindA.Sale never tries to solve captchas or identity checks, that is a human step.', next: 'Complete the verification on the page, then reopen the extension to continue this item. Nothing was filled or published.' });
      T.end('Stopped: Grailed verification screen');
      overlayWarn('Grailed is showing a verification/security screen. FindA.Sale never attempts to solve this -- please complete it yourself, then reopen the extension to continue.' + button('fas-gr-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    if (formState === 'timeout') {
      T.problem({ code: 'grailed_form_not_found', title: 'Could not find the Grailed listing form', what: 'The listing form did not appear after waiting about 8 seconds.', why: 'Either this is not the new-listing page, the page is still loading, or Grailed changed its layout.', next: 'Nothing was filled. Fill this listing by hand, or reload the Sell page and reopen the extension. Details were sent automatically; nothing is needed from you.' });
      T.end('Stopped: listing form not found');
      overlayWarn('This doesn\'t look like a fillable Grailed listing form yet (checked repeatedly for several seconds). If you\'re on the right page, this is an UNVERIFIED-selector miss -- please fill it in yourself.' + button('fas-gr-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    // BUG FIX 2026-08-19 (S-EXT-BATCH-7, P0, live-Chrome-confirmed): Category MUST run before
    // Designer -- the real Designer input (<input id="designer-autocomplete">) is DISABLED until
    // Category resolves (live-confirmed: disabled=true pre-Category, disabled=false with
    // placeholder changing to "Search and add a Designer" immediately after Category is set).
    // Previously Designer ran first every time, guaranteeing it always hit a disabled field.
    // BUG FIX 2026-08-25 round 12 (Patrick-confirmed live, screenshot showing red required-field
    // borders on Category/Sub-category/Designer/Size all still blank): direct evidence that
    // auto-publish was firing even when Category never matched at all (this run's department
    // fallback tried "Womenswear" and found zero category match there -- confirmed via
    // "override-check: pickedAny=false" in the console), which left Designer disabled and Size
    // unfillable too -- yet the OLD gate below only ever checked designerUnconfirmed (set solely by
    // the 'typed_unconfirmed' Designer outcome), never noticing Category/Designer/Size were
    // completely empty. That's a real, separate bug from the phone-verification finding earlier --
    // Grailed's own client-side required-field validation (the red borders) was blocking the actual
    // click's submission, and the extension had no idea, so it reported the same generic "couldn't
    // confirm" message either way. `publishBlocked` now tracks EVERY known reason auto-publish would
    // be unsafe (Category no-match, Designer field_missing, Designer typed-unconfirmed, no brand
    // data at all) so run() can gate on the real picture instead of Designer's one specific outcome.
    let publishBlocked = false;
    // BUG FIX 2026-09-04 (findasale-dev, BUG MODE dispatch): pickCategory() can silently resolve
    // Grailed's Department (Menswear/Womenswear) via an UNVERIFIED guess when the item has no
    // explicit gender word (see pickCategory's own comment above the guess-fallback loop). That
    // used to be visible only as a console.warn and did NOT block auto-publish -- both fixed here.
    // departmentGuessLabel, when set, names which department was guessed and is surfaced on the
    // review overlay below with the same specific, highlighted treatment as Designer-unconfirmed
    // and Country-of-Origin, instead of being buried in the generic "UNVERIFIED guesses" line.
    let departmentGuessLabel = null;
    if (item.category || grailedMappedPathParts(item).length) {
      // S-EXT-BATCH-12: pass categoryBreadcrumb alongside the clean category -- Grailed is the
      // only one of the four platforms with its own gender-level Department field, and that
      // signal ("men"/"women") only survives in the original breadcrumb, not in the clean leaf
      // name alone (see pickCategory's own comment above for the full explanation).
      T.step('Choosing the Grailed category', 'Category comes before Designer because Grailed keeps the Designer box disabled until a category is set.', { category: item.category });
      const categoryResult = await pickCategory(item.category, item.categoryBreadcrumb, item);
      if (categoryResult && categoryResult.ok) T.ok('Category set', { departmentGuess: categoryResult.departmentGuess || '' });
      if (!categoryResult.ok) {
        T.warn('category_no_match', 'No Grailed category matched "' + item.category + '"; Designer may stay disabled and auto-publish is blocked', { category: item.category });
        publishBlocked = true;
        console.warn('[FAS Grailed] Category "' + item.category + '" -- no match found in the picker; Designer field may remain disabled as a result.');
      } else if (categoryResult.departmentGuess) {
        T.warn('department_guessed', 'Department was guessed as ' + categoryResult.departmentGuess + ' because the item has no gender word; auto-publish blocked so you can confirm');
        departmentGuessLabel = categoryResult.departmentGuess;
        publishBlocked = true;
      }
    } else {
      T.warn('no_category', 'This item has no category, so the category picker was skipped and Designer will likely be disabled');
      publishBlocked = true;
      console.warn('[FAS Grailed] No category on this item -- Category picker skipped, which will likely leave the Designer field disabled too.');
    }
    // Designer is a hard gate for this platform: a genuine no-match means Grailed's own form
    // can't be submitted anyway (curated list, no free text), so this stops BEFORE filling
    // anything else rather than leaving a half-filled, unsubmittable listing behind.
    let designerUnconfirmed = false;
    if (item.brand) {
      T.step('Matching the designer "' + item.brand + '" on Grailed', 'Grailed only accepts designers from its own curated list, so the brand is typed and the matching suggestion is clicked.', { brand: item.brand });
      const designerResult = await fillDesigner(item.brand);
      T.info('designer_result', 'fillDesigner returned ' + String(designerResult), { brand: item.brand });
      if (designerResult !== 'typed_unconfirmed' && designerResult !== 'field_missing' && designerResult) T.ok('Designer matched');
      // BUG FIX 2026-08-19 (S-EXT-BATCH-7 follow-up): fillDesigner no longer returns 'no_match' --
      // see its own comment. 'typed_unconfirmed' means the text landed in the real field but the
      // suggestion click couldn't be confirmed; this is a soft flag surfaced on the review overlay
      // below, not a hard stop that blocks the rest of the form.
      if (designerResult === 'typed_unconfirmed') {
        T.warn('designer_unconfirmed', 'Designer "' + item.brand + '" was typed but Grailed\'s suggestion could not be confirmed; click the right suggestion yourself');
        designerUnconfirmed = true;
        publishBlocked = true;
        console.warn('[FAS Grailed] Designer "' + item.brand + '" was typed into the field but the suggestion list could not be confirmed -- click the correct suggestion yourself before publishing.');
      }
      if (designerResult === 'field_missing') {
        T.warn('designer_field_missing', 'Designer field not found (or still disabled); Grailed will block submission until a Designer is set');
        publishBlocked = true;
        console.warn('[FAS Grailed] Designer field not found (UNVERIFIED selector) -- continuing to fill the rest of the form, but Grailed will likely block submission without a Designer set.');
      }
    } else {
      // brand now exists on Item (2026-08-18) but is still commonly unset -- this branch
      // fires for any genuinely brand-less item, not just a structural gap. Blocks auto-publish
      // now (previously did not) -- Grailed generally requires a Designer, so auto-clicking
      // Publish on a brand-less item is exactly the same unsafe bet as the Category-miss case
      // above, not a safe default.
      T.warn('no_brand', 'This item has no brand, and Grailed requires a Designer; you will need to pick one by hand and auto-publish is blocked');
      publishBlocked = true;
      console.warn('[FAS Grailed] No brand/designer data on this item -- Grailed generally requires a Designer to be set; the organizer will need to pick one manually.');
    }
    const fillResult = await fillListing(item);
    if (looksLikeInterstitial()) {
      T.problem({ code: 'grailed_challenge_midfill', title: 'Grailed asked you to verify mid-listing', what: 'A verification or security screen appeared partway through filling this listing.', why: 'FindA.Sale never solves verifications; it stops and hands control back to you.', next: 'Complete the verification, then finish this listing by hand. Nothing further was auto-filled and nothing was published.' });
      T.end('Stopped: verification mid-listing');
      overlayWarn('Grailed is showing a verification/security screen partway through filling this listing. Please complete it yourself, then finish this listing manually -- nothing further was auto-filled.' + button('fas-gr-close', 'Close', false));
      closeBtnHandler();
      return;
    }
    // BUG FIX 2026-08-25 round 12: gate now checks publishBlocked (Category no-match, Designer
    // field_missing, Designer typed-unconfirmed, or no brand data at all) instead of only
    // designerUnconfirmed -- see the block above for the full incident writeup. Live-confirmed
    // this was firing auto-publish on a completely blank Category/Designer/Size form before this
    // fix (Grailed's own required-field validation then blocked the real click's submission with
    // no diagnostic signal to the organizer).
    T.info('publish_decision', 'autoPublish=' + !!autoPublish + ' publishBlocked=' + publishBlocked, { autoPublish: !!autoPublish, publishBlocked: publishBlocked, designerUnconfirmed: designerUnconfirmed });
    if (autoPublish && !publishBlocked) {
      await doGrailedAutoPublish(item, index, total, fillResult.photosOk, fillResult.intlShipping, fillResult.countryOriginStatus);
      return;
    }
    showReviewOverlay(item, index, total, fillResult.photosOk, fillResult.intlShipping, designerUnconfirmed, fillResult.countryOriginStatus, publishBlocked, departmentGuessLabel);
  }

  async function start() {
    await sleep(600);
    let queued;
    try { queued = await chrome.runtime.sendMessage({ type: 'getGrailedQueueItem' }); } catch (e) { return; }
    if (!queued || !queued.ok || !queued.item) return; // nothing queued -- stay silent
    T.begin({ platform: 'GRAILED', flow: 'post', item: { id: queued.item.id, title: queued.item.title }, itemPos: (queued.index + 1) + ' of ' + queued.total, ctx: { autoPublish: queued.autoPublish !== false } });
    T.step('Checking the item is a fit for Grailed', 'Grailed only allows fashion and accessories; anything else is skipped to protect your account.');

    // SAFETY GATE 2026-09-03 -- fashion-only allowlist check, run as early as possible: right after
    // we know a real queued item exists, before the duplicate-listing-guard check and before any
    // DOM interaction (run()/fillListing() never gets called for a non-match). See
    // grailedFashionMismatchReason's own comment above for the allowlist (not blocklist) polarity.
    const grReason = grailedFashionMismatchReason(queued.item.category, queued.item.title);
    if (grReason) {
      console.warn('[FAS Grailed] skipping listing (fashion-only allowlist):', queued.item.id, queued.item.title, grReason);
      T.problem({ code: 'grailed_not_fashion', title: 'Skipped: not a Grailed item', what: String(grReason), why: 'Grailed is a fashion-only marketplace and posting other items can get the account flagged.', next: 'Nothing was filled and the item was not marked as listed. Moving on to the next queued item, if any.', ctx: { category: queued.item.category } });
      T.end('Skipped (not fashion): ' + (queued.item.title || ''));
      overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Skipped <b>' + escapeHtml(queued.item.title || 'this item') + '</b> -- ' + escapeHtml(grReason) + '</div>');
      await humanPause(3500, 4500); // long enough to read the explanation modal
      // Never marks the item listed -- it genuinely was not posted, so it stays available for
      // other marketplaces. Just advances the local queue, same mechanism used everywhere else in
      // this file for a skip (see showDesignerNotFoundOverlay above).
      try { await chrome.runtime.sendMessage({ type: 'advanceGrailedQueue', itemId: queued.item.id }); } catch (e) {}
      let next = null;
      try { next = await chrome.runtime.sendMessage({ type: 'getGrailedQueueItem' }); } catch (e) {}
      if (next && next.ok && next.item) {
        // Fresh tab via background.js, not location.href -- see reopenGrailedTab's other call
        // sites in this file for why an in-page reassignment doesn't reliably reset Grailed's SPA.
        try { await chrome.runtime.sendMessage({ type: 'reopenGrailedTab' }); } catch (e) {}
      } else {
        overlay('<b>FindA.Sale</b> — all done. Happy selling!');
        setTimeout(() => bar && bar.remove(), 4000);
      }
      return;
    }

    // FEATURE 2026-08-22 (S-EXT-DUPLICATE-LISTING-GUARD) -- see fas-poshmark.js's start() for the
    // full incident writeup (a resumed Poshmark queue entry produced a real duplicate live
    // listing this session). Applied here for consistency across all auto-publish-capable
    // platforms. If the check itself fails, the item is filled for review only (1.0.90, see the catch below).
    let dupCheckFailed = false;
    try {
      const statusRes = await chrome.runtime.sendMessage({ type: 'checkItemListedStatus', itemId: queued.item.id, platform: 'GRAILED' });
      T.info('dup_check', 'checkItemListedStatus result', { ok: !!(statusRes && statusRes.ok), listed: !!(statusRes && statusRes.listed) });
      if (!statusRes || !statusRes.ok) dupCheckFailed = true; // 1.0.90: an unanswered check is not a pass
      if (statusRes && statusRes.ok && statusRes.listed) {
        T.problem({ code: 'grailed_already_listed', title: 'Skipped: already on Grailed', what: 'FindA.Sale already shows this item as listed on Grailed.', why: 'Filling it again would create a duplicate listing.', next: 'Nothing was filled. Moving on to the next queued item, if any.' });
        T.end('Skipped (already listed): ' + queued.item.title);
        const more = (queued.index + 1) < queued.total;
        try { await chrome.runtime.sendMessage({ type: 'advanceGrailedQueue', itemId: queued.item.id }); } catch (e) {}
        // BUG FIX 2026-08-28 (S-EXT-AUTOPUBLISH-STALL-FLEET): same fix as doGrailedAutoPublish
        // above -- auto-publish must not wait on a manual click past a skipped item either.
        if (more && queued.autoPublish !== false) {
          overlay('<b>FindA.Sale</b><div style="margin-top:6px">Skipped <b>' + escapeHtml(queued.item.title) + '</b> -- this already shows as listed on Grailed, so it was not filled or published again (avoiding a duplicate listing).</div>' +
            '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Auto-publish is on -- moving to the next item...</div>');
          await humanPause(3500, 4500); // long enough to read the explanation modal
          try { await chrome.runtime.sendMessage({ type: 'reopenGrailedTab' }); } catch (e) {}
          return;
        }
        overlay('<b>FindA.Sale</b><div style="margin-top:6px">Skipped <b>' + escapeHtml(queued.item.title) + '</b> -- this already shows as listed on Grailed, so it was not filled or published again (avoiding a duplicate listing).</div>' +
          (more ? button('fas-gr-next', 'Next item &#9654;', true) : '') +
          button('fas-gr-close', 'Close', false));
        const next = document.getElementById('fas-gr-next');
        if (next) next.onclick = async () => {
          try { await chrome.runtime.sendMessage({ type: 'reopenGrailedTab' }); } catch (e) {}
        };
        closeBtnHandler();
        return;
      }
    } catch (e) {
      // 1.0.90: fail closed. When FindA.Sale could not confirm the item is not already on Grailed, the form is still filled but
      // never published automatically: the organizer reviews it and clicks Publish.
      dupCheckFailed = true;
      T.warn('dup_check_failed', 'Duplicate check failed; filling for your review only (no auto-publish): ' + ((e && e.message) || e));
    }
    T.ok('Item cleared for Grailed');
    try {
      await run(queued.item, queued.index, queued.total, queued.autoPublish !== false && !dupCheckFailed);
    } catch (e) {
      T.problem({ code: 'grailed_unexpected_error', title: 'Something went wrong filling this listing', what: (e && e.message) || 'Unknown error', why: 'An unexpected error stopped the fill.', next: 'Nothing was published. Complete this listing yourself, or reopen the extension to try again. Details were sent automatically; nothing is needed from you.' });
      T.end('Stopped: unexpected error');
      overlayWarn('Something went wrong filling this listing (' + escapeHtml((e && e.message) || 'unknown error') + '). Nothing was published -- complete this listing yourself, or reopen the extension to try again.' + button('fas-gr-close', 'Close', false));
      closeBtnHandler();
    }
  }

  // ---- Cross-platform auto-remove-on-sale-elsewhere (S-EXT-CROSS-PLATFORM-AUTOREMOVE, 2026-08-22)
  // Same pattern as fas-poshmark.js's own removal block. Patrick's explicit directive: "it must
  // be built for all of them, that's part of the extension." CODE-ONLY / UNVERIFIED -- no sold
  // Grailed item exists yet to confirm these selectors against.

  function grRemNorm(s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); }

  function grRemFindButtonByText(text) {
    const want = grRemNorm(text);
    return qa('button, [role="button"], a').find((el) => grRemNorm(el.textContent) === want && el.offsetParent !== null) || null;
  }

  // BUG FIX 2026-09-04 (S-EXT-REMOVAL-WRONG-TITLE-EL, propagated from the live-confirmed Poshmark
  // fix): document.querySelector('h1, [class*="title" i]') returns the first element matching
  // EITHER half in document order, and site headers carry classes containing "subtitle" -- and
  // "title" is a literal substring of "subtitle". Live-confirmed to return a header nav element
  // reading "My Offers" instead of the listing title, so the detail-page check always failed and
  // the delete was never attempted. Prefer the real <h1>; only fall back to a class-based lookup
  // that explicitly excludes "subtitle".
  function grRemFindListingTitleEl() {
    const h1 = document.querySelector('h1');
    if (h1) return h1;
    return qa('[class*="title" i]').find((el) => !/subtitle/i.test(el.className)) || null;
  }

  // BUG FIX 2026-09-04 (S-EXT-GRAILED-MATCH-BY-CARD, live-confirmed against Patrick's real
  // /sell/for-sale page): the previous version read the TEXT of an a[href*="/listings/"] anchor,
  // but the listing anchor on a real card wraps the thumbnail and its textContent is EMPTY -- so
  // it could never match anything. The title lives on the CARD (class contains
  // "ListingForSaleCard"), whose text is a run-on of status + age + brand + title + price, e.g.
  // "Requires Action11 days agoAdidasmBored Ape Yacht Club Adidas Tracksuit Into the
  // Metaverse$225Edit Listing...". Group anchors by the numeric listing id (/listings/<id>) and
  // match on containment of the FULL stored title -- a prefix-anchored match can never fire given
  // that leading status/brand text. Returns { id, href } so the caller can address the listing by
  // id. Same never-guess discipline as everywhere else: exactly one match or null.
  function findGrailedListingMatchByTitle(title) {
    const want = grRemNorm(title);
    if (!want) return null;
    const byId = new Map();
    qa('a[href*="/listings/"]').forEach((a) => {
      const href = a.getAttribute('href') || a.href || '';
      const m = /\/listings\/(\d+)/.exec(href);
      if (!m) return;
      const id = m[1];
      const card = a.closest('[class*="ListingForSaleCard" i], [class*="listingCard" i]');
      const text = grRemNorm(card ? card.textContent : a.textContent);
      if (!text) return;
      if (!byId.has(id)) byId.set(id, { id, href: a.href, texts: [] });
      byId.get(id).texts.push(text);
    });
    // 1.0.90: the card text is a run-on ("...Adidas m<TITLE>$225Edit Listing"), so the title must END right before the price (or
    // the card text). "Black T-Shirt" no longer matches a "Vintage Black T-Shirt XL$40" card. The listing page then checks
    // Grailed's own title for exact equality (grTitleMatchesItem) before anything is deleted.
    const wantRe = new RegExp(want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s?(?:\\$|$)');
    const matches = [];
    byId.forEach((entry) => {
      if (entry.texts.some((t) => wantRe.test(t))) matches.push(entry);
    });
    return matches.length === 1 ? matches[0] : null;
  }

  // ---- AUTOMATED LIVE-LISTING DELETE (2026-10-29) ------------------------------------------------------------------------------
  // Until now a live Grailed listing that had to come down (sold elsewhere, pickup-only, unpublished, policy) was only ever linked
  // for the organizer to delete by hand (grailed_delete_control_unconfirmed). It is now deleted automatically, to the same standard
  // as Poshmark/Mercari/Vinted (id-first, 1.0.74/1.0.75), and only when every check below passes:
  //   1. The listing id comes from FindA.Sale's own record (listingRefs.GRAILED), or from exactly ONE card on /sell/for-sale whose
  //      text contains the full FindA.Sale title (findGrailedListingMatchByTitle). Zero or several matches: nothing is touched.
  //   2. The tab is sent to that listing's own page (/listings/<id>), and there Grailed's same-origin JSON must say the listing is
  //      live and belongs to the signed-in seller (grClassifyListingLookup 'live_own'). A title-matched id must also carry the
  //      FindA.Sale title in Grailed's own listing title.
  //   3. The page itself must be that listing (URL id) and must show Grailed's listing title in a heading.
  //   4. Exactly one visible, enabled "Delete" button outside any dialog (the owner sidebar ListingActions control, read live
  //      2026-10-27); then exactly one confirm control inside the dialog it opens. Nothing is clicked when either is ambiguous.
  //   5. REMOVED is reported only after Grailed's own JSON says the listing is gone (404 not_found or deleted: true). A click
  //      Grailed accepts but that does not delete is a retriable attempt failure, never a removal.
  // A hard reload after the confirm click is covered by a sessionStorage mark: the next load settles the item by the listing id
  // and never clicks again.
  const GR_DEL_NAV_KEY = 'fasGrDeleteNav';         // { id, itemId, source: 'id' | 'title', at }: sent to /listings/<id> to delete it
  const GR_DEL_CLICKED_KEY = 'fasGrDeleteClicked'; // { id, itemId, at }: the Delete control was clicked for this listing
  const GR_DEL_MARK_TTL_MS = 10 * 60 * 1000;
  const GR_DEL_CONFIRM_TEXTS = ['delete', 'delete listing', 'yes, delete', 'yes, delete it', 'yes, delete listing', 'delete it', 'confirm', 'confirm delete', 'yes', 'remove', 'remove listing'];

  function grReadMark(key) {
    try { return JSON.parse(sessionStorage.getItem(key) || 'null'); } catch (e) { return null; }
  }
  function grWriteMark(key, value) {
    try { if (value) sessionStorage.setItem(key, JSON.stringify(value)); else sessionStorage.removeItem(key); } catch (e) { /* optional */ }
  }
  // Pure: the mark when it is for this item, carries a listing id and is recent; else null.
  function grMarkFor(mark, item, now) {
    if (!mark || !item || item.id == null || String(mark.itemId) !== String(item.id)) return null;
    if (!/^\d{1,20}$/.test(String(mark.id == null ? '' : mark.id))) return null;
    const age = Number(now) - (Number(mark.at) || 0);
    return age >= 0 && age < GR_DEL_MARK_TTL_MS ? mark : null;
  }
  // Pure: the listing id of a /listings/<id> or /listings/<id>-<slug> page (never the /edit page); else null.
  function grListingPageId(pathname) {
    const m = /^\/listings\/(\d{1,20})(?:-[^/]*)?\/?$/.exec(String(pathname || ''));
    return m ? m[1] : null;
  }
  // Pure: does one of the page's heading texts show Grailed's title for this listing?
  function grPageShowsListing(headingTexts, apiTitle) {
    const want = grRemNorm(apiTitle);
    if (want.length < 3) return false;
    return (headingTexts || []).some((t) => { const n = grRemNorm(t); return n === want || (want.length >= 8 && n.indexOf(want) !== -1); });
  }
  // Pure: a title-matched id is only trusted when Grailed's own title carries the full FindA.Sale title.
  // 1.0.90: exact (normalized) equality. Containment let "Black T-Shirt" stand for "Vintage Black T-Shirt XL".
  function grTitleMatchesItem(apiTitle, itemTitle) {
    const want = grRemNorm(itemTitle);
    return want.length > 0 && grRemNorm(apiTitle) === want;
  }
  function grIsVisible(el) { return !!el && el.offsetParent !== null; }
  function grInDialog(el) {
    return !!(el && el.closest && el.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
  }
  function grPageHeadingTexts() {
    return qa('h1, h2, [class*="title" i]')
      .filter((el) => grIsVisible(el) && !/subtitle/i.test(String(el.className || '')))
      .map((el) => String(el.textContent || '').slice(0, 400));
  }
  // Exactly one visible, enabled "Delete" button outside any dialog. The owner sidebar's ListingActions control wins when several match.
  function grFindDeleteButton() {
    const all = qa('button, [role="button"]').filter((el) => grIsVisible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
      !grInDialog(el) && /^(delete|delete listing)$/.test(grRemNorm(el.textContent)));
    const preferred = all.filter((el) => /ListingActions/i.test(String(el.className || '')));
    const pick = preferred.length ? preferred : all;
    return pick.length === 1 ? pick[0] : null;
  }
  function grOpenDialogs() { return qa('[role="dialog"], [role="alertdialog"], [aria-modal="true"]').filter(grIsVisible); }
  // Exactly one open dialog, and in it the confirm control (first match by GR_DEL_CONFIRM_TEXTS order). Never the trigger itself.
  function grFindConfirmButton(trigger) {
    const dialogs = grOpenDialogs();
    if (dialogs.length !== 1) return null;
    const buttons = Array.from(dialogs[0].querySelectorAll('button, [role="button"]')).filter((el) => el !== trigger && grIsVisible(el) &&
      !el.disabled && el.getAttribute('aria-disabled') !== 'true');
    for (const want of GR_DEL_CONFIRM_TEXTS) {
      const hit = buttons.filter((el) => grRemNorm(el.textContent) === want);
      if (hit.length === 1) return hit[0];
      if (hit.length > 1) return null;
    }
    return null;
  }
  async function grPoll(getter, timeoutMs, stepMs) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      let v = null;
      try { v = await getter(); } catch (e) { v = null; }
      if (v) return v;
      if (Date.now() >= end) return null;
      await sleep(stepMs || 400);
    }
  }
  // true once Grailed's own JSON says the listing is gone (signed-in seller verified); polls up to timeoutMs.
  async function grWaitListingGone(id, timeoutMs) {
    const gone = await grPoll(async () => {
      const look = await grLookupListingById(id);
      if (!look.ok) return null;
      return grClassifyListingLookup(look.status, look.json, look.meId).kind === 'removed' ? true : null;
    }, timeoutMs, 1500);
    return gone === true;
  }

  // Sends the removal tab to the listing's own page; the next load runs grDeleteOnListingPage (see runGrailedRemovalQueue).
  async function grGoToListingForDelete(item, id, source) {
    grWriteMark(GR_DEL_NAV_KEY, { id: String(id), itemId: String(item.id), source: source, at: Date.now() });
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Opening <b>' + escapeHtml(item.title) + '</b> on Grailed to remove it…</div>');
    await humanPause(1200, 2200);
    location.href = 'https://www.grailed.com/listings/' + id;
  }

  // On /listings/<id>: verify, delete, verify gone. Returns a result string (see grReportDeleteResult). Clicks only when every check passes.
  // 2026-12-23: ask the background right before every remove click (same account, not paused). A refusal
  // halts this run here: nothing is clicked, reported or advanced.
  async function fasMayRemove(platform, item) {
    let r = null;
    try { r = await chrome.runtime.sendMessage({ type: 'fasConfirmRemoval', platform: platform, itemId: item && item.id }); } catch (e) { r = null; }
    if (r && r.ok === true) return;
    console.log('[FAS] removal stopped before the click: ' + ((r && r.error) || 'no answer'));
    await new Promise(() => {});
  }
  async function grDeleteOnListingPage(item, id, source) {
    const look = await grLookupListingById(id);
    if (!look.ok) return 'listing_lookup_failed';
    const verdict = grClassifyListingLookup(look.status, look.json, look.meId);
    if (verdict.kind === 'removed') return 'already_gone';
    if (verdict.kind === 'sold') return 'sold_on_grailed';
    if (verdict.kind === 'live_other') return 'not_own_listing';
    if (verdict.kind !== 'live_own') return 'owner_unverified';
    const apiTitle = look.json && look.json.data ? String(look.json.data.title || '') : '';
    if (source === 'title' && !grTitleMatchesItem(apiTitle, item.title)) return 'title_mismatch';
    if (grListingPageId(location.pathname) !== String(id)) return 'wrong_listing_page';
    const shown = await grPoll(() => (grPageShowsListing(grPageHeadingTexts(), apiTitle) ? true : null), 8000, 400);
    if (!shown) return 'listing_not_shown_on_page';
    const del = await grPoll(() => grFindDeleteButton(), 6000, 400);
    if (!del) return 'no_delete_button';
    await humanPause(500, 900);
    grWriteMark(GR_DEL_CLICKED_KEY, { id: String(id), itemId: String(item.id), at: Date.now() });
    await fasMayRemove('GRAILED', item);
    syntheticClick(del);
    let confirm = await grPoll(() => grFindConfirmButton(del), 5000, 300);
    if (!confirm) {
      if (await grWaitListingGone(id, 3000)) return 'deleted'; // no confirm step: the click itself deleted it
      // A synthetic click Grailed ignored (no dialog opened at all): one real (trusted) click on the same, still-present control.
      // An open dialog without one clear confirm control is left alone.
      const again = grFindDeleteButton();
      if (again === del && grOpenDialogs().length === 0) {
        await fasMayRemove('GRAILED', item);
        await trustedClick(del);
        confirm = await grPoll(() => grFindConfirmButton(del), 5000, 300);
      }
      if (!confirm) return (await grWaitListingGone(id, 3000)) ? 'deleted' : 'no_confirm_dialog';
    }
    await humanPause(400, 800);
    await fasMayRemove('GRAILED', item);
    syntheticClick(confirm);
    if (await grWaitListingGone(id, 9000)) return 'deleted';
    // Confirm still on screen: the synthetic click was ignored -- one trusted click on it.
    if (grFindConfirmButton(del) === confirm) {
      await fasMayRemove('GRAILED', item);
      await trustedClick(confirm);
      if (await grWaitListingGone(id, 9000)) return 'deleted';
    }
    return 'delete_unverified';
  }

  // One place that turns a delete result into the background message. REMOVED only for a listing Grailed says is gone.
  function grReportDeleteResult(item, id, result) {
    const href = 'https://www.grailed.com/listings/' + id;
    const link = '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener" style="color:#9ad9b0">' + escapeHtml(href) + '</a>';
    grWriteMark(GR_DEL_CLICKED_KEY, null);
    grWriteMark(GR_DEL_NAV_KEY, null);
    const send = (m) => { try { chrome.runtime.sendMessage(Object.assign({ platform: 'GRAILED', itemId: item.id, continueUrl: GRAILED_REMOVAL_CONTINUE_URL }, m)); } catch (e) {} };
    if (result === 'deleted' || result === 'already_gone') {
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">' + (result === 'deleted' ? 'Removed <b>' + escapeHtml(item.title) + '</b> from Grailed.' : '<b>' + escapeHtml(item.title) + '</b> was already removed on Grailed -- recorded as removed.') + '</div>');
      send({ type: 'crossPlatformRemovalDeleted', note: result === 'deleted' ? 'deleted on Grailed; listing ' + id + ' confirmed gone' : 'already removed on Grailed' });
      return;
    }
    if (result === 'not_own_listing' || result === 'title_mismatch' || result === 'sold_on_grailed') {
      // Permanent: never delete someone else's listing, a listing that is not this item, or one that sold on Grailed itself.
      const why = result === 'sold_on_grailed' ? 'it shows as sold on Grailed, which cannot be deleted' : 'it could not be confirmed as your listing of this item';
      overlayWarn('<b>' + escapeHtml(item.title) + '</b> was NOT removed from Grailed: ' + why + ' (' + link + '). Nothing was deleted.' + button('fas-gr-close', 'Close', false));
      send({ type: 'crossPlatformRemovalSkipped', reason: result === 'sold_on_grailed' ? 'listing_sold_on_grailed' : (result === 'title_mismatch' ? 'no_confident_listing_match' : 'listing_not_owned') });
      return;
    }
    overlayWarn('Could not finish removing <b>' + escapeHtml(item.title) + '</b> from Grailed (' + escapeHtml(result) + '). It has NOT been marked removed; FindA.Sale will try again. Listing: ' + link + button('fas-gr-close', 'Close', false));
    send({ type: 'crossPlatformRemovalAttemptFailed', reason: 'grailed_' + result });
  }

  // Retained for reference/back-compat only. As of the 2026-09-04 fix below, background.js owns
  // reporting a removal -- it does so on receiving 'crossPlatformRemovalDeleted', which is only ever
  // sent after a CONFIRMED delete. This content script no longer reports removals itself.
  async function reportGrailedRemoved(item) {
    try { await chrome.runtime.sendMessage({ type: 'markItemRemovedByRemoval', itemId: item.id, platform: 'GRAILED' }); } catch (e) {}
  }

  // Deliberately null: where the tab should go next after the queue advances is left to
  // background.js's own configured value, because Grailed's manage URL used here previously
  // ('https://www.grailed.com/sell') is CONFIRMED WRONG -- see the create-form detection in
  // runGrailedRemovalQueue below. Sending a known-bad continueUrl would just re-strand the flow on
  // the create-listing form. (CFG is not injected into this content script's world -- only
  // background.js imports config.js -- so this file cannot read the configured value itself; that
  // was BUG FIX 2026-08-22's ReferenceError.)
  const GRAILED_REMOVAL_CONTINUE_URL = null;

  // BUG FIX 2026-09-04 (S-EXT-REMOVAL-ADVANCE-ON-FAILURE, propagated from the live-confirmed
  // Poshmark fix): this used to advance the queue after EVERY attempt, success or failure, and
  // report the removal off a flag that merely meant "a delete button existed". A failed removal was
  // therefore never retried while the listing stayed live, and a listing that was never actually
  // deleted could still be recorded as removed. All three queue transitions are now owned by
  // background.js and driven by messages that say exactly what happened:
  //   crossPlatformRemovalDeleted       -- CONFIRMED delete: report, advance, continue.
  //   crossPlatformRemovalSkipped       -- PERMANENT failure: report the skip, advance, continue.
  //   crossPlatformRemovalAttemptFailed -- TRANSIENT failure: do NOT advance until 3 attempts fail.
  // Every send is fire-and-forget: background navigates this tab onward, so awaiting the reply would
  // just race the navigation that tears this content script down.
  // ---- ID-FIRST REMOVAL (1.0.75, 2026-10-27, mirrors fas-poshmark.js poshRemoveByListingId) --------------------------------------
  // Before 1.0.75 Grailed removal matched by title only and never read listingRefs, so a retitled listing (live: 105000124 is
  // "REBECCA STONE Graphic T-Shirt, Black Cotton wash Patterned" on Grailed, "Graphic T-Shirt, Rebecca Stone, Black Cotton" on
  // FindA.Sale) or one already gone never resolved. The id now decides first, read-only, from Grailed's same-origin JSON
  // (live-confirmed 2026-10-27 in Patrick's signed-in Chrome):
  //   GET /api/listings/<id>  live, own  200 { data: { id, seller: { id: <me> }, sold: false, deleted: false, hidden } }
  //                           (104003051 is hidden: true with an active_rejection "needs_better_photos" -- still a live, owned listing)
  //                           missing    404 { error: { code: 3, error_id: "not_found", message: "Listing not found" } }
  //                           sold/deleted listings carry data.sold / data.sold_at / data.deleted (fields present on every listing;
  //                           no sold or deleted Grailed listing exists on this account to observe live)
  //   GET /api/users/me       200 { data: { id: <me>, username } } -- the signed-in seller; without it nothing here is trusted.
  // DELETE (2026-10-29): a live, owned listing is now deleted automatically on its own /listings/<id> page -- see
  // grDeleteOnListingPage above for every check that has to pass first, and for the gone-check that gates REMOVED.
  function grRemovalListingId(item) {
    const refs = item && item.listingRefs && typeof item.listingRefs === 'object' ? item.listingRefs : null;
    const v = refs ? refs.GRAILED : null;
    const s = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : String(typeof v === 'string' ? v : '').trim();
    if (/^\d{1,20}$/.test(s)) return s;
    if (/^https?:\/\/(?:[a-z0-9-]+\.)*grailed\.com\//i.test(s)) {
      const m = /\/listings\/(\d{1,20})(?:[-/?#]|$)/.exec(s);
      return m ? m[1] : null;
    }
    return null;
  }

  // Pure. Returns { kind: 'removed' | 'sold' | 'live_own' | 'live_other' | 'unknown', detail }.
  function grClassifyListingLookup(httpStatus, json, meId) {
    const me = meId != null && /^\d+$/.test(String(meId)) ? String(meId) : '';
    const body = json && typeof json === 'object' ? json : null;
    const err = body && body.error && typeof body.error === 'object' ? body.error : null;
    // 1.0.90: only Grailed's own "not_found" answer means gone. A bare 404 (an API path change, a proxy page) is unknown, so the
    // title search on /sell/for-sale decides instead of recording the item removed.
    const notFound = !!(err && /^not_found$/i.test(String(err.error_id || ''))) && (httpStatus === 404 || httpStatus === 410 || !(httpStatus >= 200 && httpStatus < 300));
    if (notFound) return me ? { kind: 'removed', detail: 'http_' + httpStatus } : { kind: 'unknown', detail: 'not_found_signed_in_unverified' };
    if (httpStatus === 404 || httpStatus === 410) return { kind: 'unknown', detail: 'bare_http_' + httpStatus };
    if (err) return { kind: 'unknown', detail: 'error:' + String(err.error_id || err.code || '') };
    if (!(httpStatus >= 200 && httpStatus < 300)) return { kind: 'unknown', detail: 'http_' + httpStatus };
    const d = body && body.data && typeof body.data === 'object' ? body.data : null;
    if (!d || d.id == null) return { kind: 'unknown', detail: 'no_listing' };
    const seller = d.seller && d.seller.id != null ? String(d.seller.id) : '';
    if (!seller || !me) return { kind: 'unknown', detail: 'owner_unverified' };
    if (seller !== me) return { kind: 'live_other', detail: 'seller_mismatch' };
    if (d.deleted === true) return { kind: 'removed', detail: 'deleted' };
    if (d.sold === true || d.sold_at) return { kind: 'sold', detail: 'sold' };
    return { kind: 'live_own', detail: d.hidden === true ? 'hidden' : 'active' };
  }

  async function grLookupListingById(id) {
    try {
      const opts = { credentials: 'include', headers: { 'Accept': 'application/json' } };
      const meRes = await fetch('/api/users/me', opts);
      let meId = null;
      try { const mj = await meRes.json(); meId = mj && mj.data && mj.data.id != null ? mj.data.id : null; } catch (e) { meId = null; }
      const res = await fetch('/api/listings/' + encodeURIComponent(id), opts);
      let json = null;
      try { json = await res.json(); } catch (e) { json = null; }
      return { ok: true, status: res.status, json: json, meId: meRes.ok ? meId : null };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 120) };
    }
  }

  // Returns true when this run is fully handled (reported); false = fall back to the title flow. RESYNC_VERIFY never deletes.
  async function grRemoveByListingId(item) {
    const id = grRemovalListingId(item);
    if (!id) return false;
    const verifyOnly = item.reason === 'RESYNC_VERIFY';
    const look = await grLookupListingById(id);
    if (!look.ok) {
      console.log('[FAS Grailed] removal: listing id check failed (' + look.error + ') -- falling back to the title search.');
      return false;
    }
    const verdict = grClassifyListingLookup(look.status, look.json, look.meId);
    console.log('[FAS Grailed] removal: listing id ' + id + ' -> ' + verdict.kind + ' (' + verdict.detail + ')');
    if (verdict.kind === 'removed') {
      if (verifyOnly) {
        try { chrome.runtime.sendMessage({ type: 'crossPlatformRemovalSkipped', platform: 'GRAILED', itemId: item.id, reason: 'listing_not_found', verifyOnly: true, continueUrl: GRAILED_REMOVAL_CONTINUE_URL }); } catch (e) {}
        return true;
      }
      overlay('<b>FindA.Sale</b><div style="margin-top:6px"><b>' + escapeHtml(item.title) + '</b> was already removed on Grailed -- recorded as removed.</div>');
      try {
        chrome.runtime.sendMessage({ type: 'crossPlatformRemovalDeleted', platform: 'GRAILED', itemId: item.id, note: 'already removed on Grailed', continueUrl: GRAILED_REMOVAL_CONTINUE_URL });
      } catch (e) {}
      return true;
    }
    if (verdict.kind === 'live_own') {
      if (verifyOnly) {
        try { chrome.runtime.sendMessage({ type: 'crossPlatformRemovalSkipped', platform: 'GRAILED', itemId: item.id, reason: 'verify_still_live', verifyOnly: true, continueUrl: GRAILED_REMOVAL_CONTINUE_URL }); } catch (e) {}
        return true;
      }
      // 2026-10-29: delete it on its own page (grDeleteOnListingPage re-verifies everything there before any click).
      await grGoToListingForDelete(item, id, 'id');
      return true;
    }
    return false; // live_other, unknown, or sold (Grailed has no sold path of its own): today's title flow decides
  }

  async function runGrailedRemovalQueue(item, index, total) {
    overlay('<b>FindA.Sale</b> \u2014 ' + (window.FAS_REMOVAL_REASON ? window.FAS_REMOVAL_REASON.overlayLine(item, index, total) : 'removing item ' + (index + 1) + ' of ' + total) + ': <b>' + escapeHtml(item.title) + '</b>\u2026');
    await humanPause(400, 800);
    const verifyOnly = item.reason === 'RESYNC_VERIFY';
    const now = Date.now();
    // 2026-10-29: the Delete control was already clicked for this item and the page then reloaded. Settle it by the listing id
    // (REMOVED only when Grailed says it is gone) and never click again from here.
    const clicked = grMarkFor(grReadMark(GR_DEL_CLICKED_KEY), item, now);
    if (clicked && !verifyOnly) {
      const gone = await grWaitListingGone(clicked.id, 6000);
      grReportDeleteResult(item, clicked.id, gone ? 'deleted' : 'delete_unverified');
      return;
    }
    // 2026-10-29: this run sent the tab to the listing's own page to delete it.
    const nav = grMarkFor(grReadMark(GR_DEL_NAV_KEY), item, now);
    if (nav && !verifyOnly) {
      if (grListingPageId(location.pathname) === nav.id) {
        const result = await grDeleteOnListingPage(item, nav.id, nav.source === 'title' ? 'title' : 'id');
        grReportDeleteResult(item, nav.id, result);
      } else {
        grReportDeleteResult(item, nav.id, 'listing_page_not_reached'); // sent there and did not arrive: retry later, never loop
      }
      return;
    }
    // 1.0.75: the stored Grailed listing id decides first (removed / live); the title flow below is the fallback.
    if (await grRemoveByListingId(item)) return;
    if (item.reason === 'RESYNC_VERIFY') {
      // A verify run never deletes. The id could not settle it, and the title flow below can reach a delete, so stop here.
      try { chrome.runtime.sendMessage({ type: 'crossPlatformRemovalSkipped', platform: 'GRAILED', itemId: item.id, reason: 'verify_unresolved', verifyOnly: true, continueUrl: GRAILED_REMOVAL_CONTINUE_URL }); } catch (e) {}
      return;
    }
    // 2026-10-29: already on a listing page whose heading carries this item's title (no stored id): delete it here with the
    // same checks as the id path (the title must also be in Grailed's own title for this listing id).
    const pageTitleEl = grRemFindListingTitleEl();
    const pageListingId = grListingPageId(location.pathname);
    if (pageListingId && pageTitleEl && grRemNorm(pageTitleEl.textContent).indexOf(grRemNorm(item.title)) !== -1) {
      grReportDeleteResult(item, pageListingId, await grDeleteOnListingPage(item, pageListingId, 'title'));
      return;
    }
    // LIVE FINDING 2026-09-04 (S-EXT-GRAILED-DELETE-CONTROL-NOT-FOUND): Grailed's delete control
    // was searched for on BOTH https://www.grailed.com/listings/<id>/edit and the listing card on
    // https://www.grailed.com/sell/for-sale, and found on NEITHER. The edit page has zero elements
    // whose text or aria-label matches /delete|remove/i and the word "delete" does not appear
    // anywhere in its body; the card exposes only two anchors (the thumbnail link, whose text is
    // empty, and "Edit Listing") with no kebab or overflow menu. Caveat worth preserving: the one
    // listing available to inspect was in a "Requires Action" moderation state, which may suppress
    // controls a normal listing would show -- so this is "NOT FOUND", not "proven absent". Either
    // way Grailed's delete path is UNCONFIRMED and must not be guessed. RESOLVED 2026-10-29: the Delete control lives on the
    // listing's own /listings/<id> page (owner sidebar), so a single confident match is opened there and deleted by
    // grDeleteOnListingPage (verified before and after).
    const match = findGrailedListingMatchByTitle(item.title);
    if (!match) {
      // BUG FIX 2026-09-04 (S-EXT-GRAILED-WRONG-PAGE-GUARD-TOO-BROAD): the previous guard tested
      // location.pathname.indexOf('/sell') === 0, which now ALSO matches the CORRECT listings page
      // '/sell/for-sale' -- it would have reported the real listings page as "this is the create
      // form". Detect the create form narrowly instead: exactly '/sell' (live-confirmed to redirect
      // to '/sell/new') or anything under '/sell/new'.
      const path = location.pathname.replace(/\/+$/, '') || '/';
      const onGrailedCreateForm = path === '/sell' || path.indexOf('/sell/new') === 0;
      if (onGrailedCreateForm) {
        overlayWarn('FindA.Sale landed on Grailed\'s create-a-listing form instead of your listings page, so there was nothing to search. Please remove "' + escapeHtml(item.title) + '" from Grailed yourself. This item has NOT been marked removed and will be retried.' + button('fas-gr-close', 'Close', false));
        try { chrome.runtime.sendMessage({ type: 'crossPlatformRemovalAttemptFailed', platform: 'GRAILED', itemId: item.id, reason: 'grailed_on_create_form_not_listings', continueUrl: GRAILED_REMOVAL_CONTINUE_URL }); } catch (e) {}
        return;
      }
      overlayWarn('No confident match for "' + escapeHtml(item.title) + '" in your Grailed listings (zero or more than one found) -- skipped, not guessed.' + button('fas-gr-close', 'Close', false));
      try { chrome.runtime.sendMessage({ type: 'crossPlatformRemovalSkipped', platform: 'GRAILED', itemId: item.id, reason: 'no_confident_listing_match', continueUrl: GRAILED_REMOVAL_CONTINUE_URL }); } catch (e) {}
      return;
    }
    // 2026-10-29: exactly one card carries the full title -> open that listing and delete it there. grDeleteOnListingPage
    // re-checks ownership and that Grailed's own title for this id contains the FindA.Sale title before any click.
    await grGoToListingForDelete(item, match.id, 'title');
  }

  async function maybeRunGrailedRemoval() {
    let queued;
    try { queued = await chrome.runtime.sendMessage({ type: 'getRemovalQueueItemFor', platform: 'GRAILED' }); } catch (e) { return false; }
    if (!queued || !queued.ok || !queued.item) return false;
    await runGrailedRemovalQueue(queued.item, queued.index, queued.total);
    return true;
  }

  (async () => {
    const ranRemoval = await maybeRunGrailedRemoval();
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
  const PLATFORM = 'GRAILED';
  try {
    if (window.__FAS_CHALLENGE__) window.__FAS_CHALLENGE__.watch({ platform: PLATFORM });
  } catch (e) { /* never break the page script */ }
})();
