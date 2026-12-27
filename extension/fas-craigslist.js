/* FindA.Sale — content script on post.craigslist.org/*.
 * Craigslist "for sale by owner" autofill (ADR-084 extension, 2026-07-17). Unlike the Facebook
 * flow, Craigslist's posting flow is plain, server-rendered HTML across several FULL-PAGE steps
 * (?s=subarea -> ?s=type -> ?s=cat -> ?s=edit -> images -> publish), so NO React synthetic-event
 * tricks and NO chrome.debugger are needed: ordinary value setters, radio .checked + change, and
 * native button clicks drive the form. Same hard-error-only philosophy as fas-content.js -- it
 * never guesses past a step it can't confidently complete.
 * GUARDRAIL (legal-reviewed): the human owns login and ALL phone/email/CAPTCHA verification --
 * this script never guesses past a verification step it doesn't recognize (hands off to the human
 * instead, see showReviewOverlay()). The publish click itself IS automatable and IS performed by
 * this script (doPreviewStep(), guarded by the shared "Publish automatically" popup checkbox,
 * checked by default per the 2026-07-17 locked decision: full automation including auto-publish is
 * non-negotiable, off-by-default toggle language refers to the PRO/TEAMS-only risk-disclosure
 * framing, not to publish being disabled by default). STALE COMMENT CORRECTED 2026-08-06/07 -- an
 * earlier version of this file (pre auto-publish) genuinely did stop before publish; that is no
 * longer true and this comment previously said otherwise, causing real confusion.
 */
(function () {
  const POST_URL = 'https://post.craigslist.org/';

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
  async function humanPause(minMs, maxMs) { await sleep(minMs + Math.random() * (maxMs - minMs)); }
  function norm(s) { return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase(); }
  function bodyText() { return (document.body && document.body.innerText) || ''; }
  function q(sel) { return document.querySelector(sel); }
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

  // Shared step narration + diagnostics (fas-trace.js). Guarded so a missing module or a logging error can never break a posting.
  function FT(method) {
    try {
      const t = (typeof window !== 'undefined' && window.FAS_TRACE) || null;
      if (t && typeof t[method] === 'function') return t[method].apply(t, Array.prototype.slice.call(arguments, 1));
    } catch (e) { /* logging must never break the flow */ }
    return undefined;
  }
  function ftRespCtx(r) { return { gotResponse: r != null, ok: r && r.ok, status: r && (r.status || r.httpStatus), error: r && r.error ? String(r.error).slice(0, 120) : undefined }; }
  // Tells the backend this item is listed on Craigslist, and records the outcome (ok flag / http status) in the trail.
  // Same message and same best-effort behaviour as the three call sites that used to inline it; never throws.
  async function markListedTraced(item, waitMs, via) {
    FT('step', 'Telling FindA.Sale this item is now listed on Craigslist', 'So it shows as listed, is not offered for posting again, and gets a renewal date.', { via: via });
    let resp = null;
    try {
      let ref = await fasListingRef('CRAIGSLIST', waitMs);
      const C = (typeof self !== 'undefined' && self.FAS_LISTING_REF) || null;
      // A link to some other posting on this page must never be saved as this item's id.
      if (ref.remoteListingUrl && C && C.craigslistUrlMatchesTitle && !C.craigslistUrlMatchesTitle(ref.remoteListingUrl, item.title)) ref = { remoteListingId: null, remoteListingUrl: null };
      resp = await chrome.runtime.sendMessage({ type: 'markListed', itemId: item.id, ...ref, platform: 'CRAIGSLIST' });
    } catch (e) {
      FT('warn', 'mark_listed_threw', 'Could not record the listing with FindA.Sale: ' + ((e && e.message) || 'unknown') + '. The Craigslist post itself is not affected.', { via: via });
      return null;
    }
    if (resp && resp.ok === false) FT('warn', 'mark_listed_rejected', 'FindA.Sale did not accept the listed-on-Craigslist record', Object.assign({ via: via }, ftRespCtx(resp)));
    else FT('ok', 'Recorded as listed on Craigslist', Object.assign({ via: via }, ftRespCtx(resp)));
    return resp;
  }

  // Craigslist Prohibited Items gate (added S-CROSS-MARKETPLACE-AUDIT-2026-09-03) -- this platform
  // auto-publishes BY DEFAULT (see file header above), the exact same risk profile as the Facebook
  // incident that triggered this cross-marketplace audit (a dagger was auto-submitted to Facebook
  // because fas-content.js's own pre-submit check had zero weapon keywords at the time). Craigslist
  // had NO check anywhere before this fix -- confirmed via grep, this file never referenced
  // weapon/firearm/gun/alcohol/counterfeit in any form prior to this session. Mirrors
  // isFacebookRestrictedItem()/facebookRestrictionReason() in extensionController.ts and the
  // CRAIGSLIST rule in marketplaceEligibilityRules.ts (kept in sync manually, same pattern as
  // fas-content.js's own coin/weapon check) -- keyword lists sourced directly from
  // craigslist.org/about/prohibited, fetched live this session. Deliberately does NOT ban generic
  // knives/swords -- see the backend rule's own comment for why.
  // EXTENDED S-CROSS-MARKETPLACE-COMPLIANCE-AUDIT-2026-09-18 (see claude_docs/audits/
  // cross-marketplace-compliance-audit-2026-09-18.md and the same-day backend registry edit
  // to marketplaceEligibilityRules.ts's CRAIGSLIST rule -- kept in sync with that rule
  // verbatim). Added gambling/gift-ticket/government-document/burglary-tool/stud-service
  // keywords and widened 'hazmat'/'narcotic' to also match the policy's own broader phrasing.
  const CL_PROHIBITED_NAME_KEYWORDS = [
    'weapon', 'firearm', 'gun', 'ammo', 'ammunition', 'gunpowder', 'firework', 'explosive',
    'stun gun', 'spear gun', 'taser',
    'prescription', 'narcotic', 'controlled substance',
    'alcohol', 'liquor', 'wine', 'beer', 'tobacco', 'cigarette', 'cigar',
    'recalled', 'hazmat', 'hazardous material',
    'ivory',
    'counterfeit', 'replica', 'pirated',
    'stolen',
    'lottery ticket', 'raffle ticket', 'slot machine', 'gambling',
    'gift card', 'government document', 'birth certificate',
    'burglary tool', 'altered serial number', 'stud service',
    // ROUND 2 (see marketplaceEligibilityRules.ts's CRAIGSLIST rule, same comment): government-
    // assistance goods (food stamps, WIC vouchers).
    'food stamp', 'wic voucher',
    // 2026-09-25: weapon-synonym + police-insignia additions, mirrors the same-day
    // marketplaceEligibilityRules.ts CRAIGSLIST rule edit (see that rule's comment for sourcing).
    'pepper spray', 'brass knuckle', 'nunchuck', 'nunchaku', 'baton', 'butterfly knife', 'throwing star',
    'police insignia',
    // 2026-09-25-ROUND2: mirrors the same-day marketplaceEligibilityRules.ts CRAIGSLIST rule
    // edit (bedding/food/cosmetics/animal/military-ordnance findings from a harder second pass).
    'unsanitized', 'used mattress', 'biohazard',
    'homemade food', 'home-canned', 'opened cosmetics', 'used makeup',
    'taxidermy',
    'ordnance', 'inert grenade', 'not demilitarized',
  ];
  // BONUS FIX found during the 2026-09-18 mirror-sync pass (not a new audit finding --
  // pre-existing drift from S-EXT-ELIGIBILITY-SUBSTRING-FIX-2026-09-03, which added a
  // 'gunmetal' excludeKeywords guard to every other platform's backend rule and this file's
  // own weapon-keyword check, but was never ported to this file specifically). Without this,
  // a golf club titled e.g. "...Gunmetal Black" would be wrongly blocked here on Craigslist's
  // content-script gate (bare 'gun' substring match) even though the backend registry already
  // excludes it.
  const CL_PROHIBITED_EXCLUDE_KEYWORDS = ['gunmetal'];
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
  function craigslistRestrictionReason(category, title) {
    const haystack = (String(category || '') + ' ' + String(title || '')).toLowerCase();
    if (!haystack.trim()) return null;
    if (CL_PROHIBITED_EXCLUDE_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) return null;
    if (CL_PROHIBITED_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Craigslist does not allow this category of item (weapons, alcohol/tobacco, drugs, counterfeit/replica goods, and several other restricted categories are prohibited).';
    }
    return null;
  }

  // ---- 48-hour same-item/category/area repost guard (S-EXT-CRAIGSLIST-48H-REPOST-GUARD, added
  // 2026-09-22, per claude_docs/architecture/marketplace-ban-risk-playbook.md Part 4/Craigslist) --
  // Craigslist's own help page states the one official, citable posting-cadence rule: "Post each
  // item/offering no more than once every 48 hours" (same item/category/area). No official
  // per-day/per-hour cap exists, and none is assumed or hardcoded here -- this guard enforces ONLY
  // that one official 48h rule, nothing more. Tracked directly in chrome.storage.local (the same
  // direct-from-content-script storage pattern fas-vinted.js/fas-poshmark.js already use, not
  // routed through background.js), keyed by itemId+category+area so a genuinely different
  // category or area for the same physical item is not wrongly blocked -- matching Craigslist's
  // own rule text exactly. Pruned on every read/write so this object never grows unbounded across
  // a long-running organizer account. Blocks (skips, same UX as the Prohibited Items gate above)
  // rather than only warning, per the fix spec -- the organizer should never have to remember this
  // rule themselves.
  const CL_REPOST_WINDOW_MS = 48 * 60 * 60 * 1000;
  const CL_REPOST_STORAGE_KEY = 'fasCraigslistRecentPosts';
  function craigslistRepostKey(item) {
    const area = norm((item && (item.saleCity || item.city || item.geographicArea)) || '');
    const category = norm((item && item.category) || '');
    return String((item && item.id) || '') + '|' + category + '|' + area;
  }
  async function craigslistRepostBlockReason(item) {
    let recent;
    try {
      const got = await chrome.storage.local.get([CL_REPOST_STORAGE_KEY]);
      recent = got[CL_REPOST_STORAGE_KEY] || {};
    } catch (e) { return null; } // best-effort -- never block a real post over a storage read failure
    const now = Date.now();
    const last = recent[craigslistRepostKey(item)];
    if (last && (now - last) < CL_REPOST_WINDOW_MS) {
      const hoursAgo = Math.max(1, Math.floor((now - last) / 3600000));
      const hoursLeft = Math.max(1, Math.ceil((CL_REPOST_WINDOW_MS - (now - last)) / 3600000));
      return 'Craigslist only allows reposting the same item/category/area once every 48 hours (Craigslist\'s own posting rule) -- this item was posted here about ' + hoursAgo + 'h ago. Try again in about ' + hoursLeft + ' more hour' + (hoursLeft === 1 ? '' : 's') + ', or change the category/area first if that\'s genuinely different this time.';
    }
    return null;
  }
  async function recordCraigslistPost(item) {
    try {
      const got = await chrome.storage.local.get([CL_REPOST_STORAGE_KEY]);
      const recent = got[CL_REPOST_STORAGE_KEY] || {};
      const now = Date.now();
      const pruned = {};
      for (const k of Object.keys(recent)) { if (now - recent[k] < CL_REPOST_WINDOW_MS) pruned[k] = recent[k]; }
      pruned[craigslistRepostKey(item)] = now;
      await chrome.storage.local.set({ [CL_REPOST_STORAGE_KEY]: pruned });
    } catch (e) { /* best-effort -- never block a real, already-confirmed publish over a storage write failure */ }
  }

  function hardError(step, detail) {
    const e = new Error(detail || ('Could not find what I expected on the ' + step + ' step.'));
    e.fasStep = step;
    return e;
  }

  // ---- Craigslist login-state detection (2026-08-08, best-effort, DOM-based; informational
  // only, NEVER a hard gate -- Craigslist fully supports guest posting via email verification,
  // see the FromEMail field comment in doEditStep below, so "not logged in" must never block
  // posting). Content scripts cannot read Craigslist's own httpOnly session cookie via
  // document.cookie, so this reads the page's own account-status chrome instead. Returns
  // true/false when a clear signal is found on THIS step, or null when this particular step
  // shows no account chrome at all (many post-flow screens don't) -- null means "genuinely
  // unknown on this step", never treated as "logged out".
  function isLoggedIntoCraigslist() {
    const lower = bodyText().toLowerCase();
    if (/logged in as/.test(lower)) return true;
    const clickable = Array.from(document.querySelectorAll('a, button'));
    const hasLogout = clickable.some((el) => {
      const t = norm(el.textContent);
      return t === 'log out' || t === 'logout' || t.indexOf('log out') !== -1;
    });
    if (hasLogout) return true;
    const hasLogin = clickable.some((el) => {
      const t = norm(el.textContent);
      return t === 'log in' || t === 'login' || t === 'sign in';
    });
    if (hasLogin) return false;
    return null;
  }

  // Reports an observed state to the worker (fire-and-forget, best-effort). Only reports a
  // definite true/false -- a null (unknown-on-this-step) reading is deliberately NOT sent, so it
  // can never overwrite a real prior reading in chrome.storage.local with "unknown". Used by
  // background.js's checkRenewals to avoid starting an unattended Craigslist auto-renew run
  // against a wall it can't get through, and surfaced informationally in the popup.
  async function reportLoginState() {
    const state = isLoggedIntoCraigslist();
    FT('info', 'login_state', 'Craigslist account state seen on this page: ' + (state === null ? 'unknown' : state ? 'logged in' : 'logged out (guest posting is still allowed)'), { loggedIn: state });
    if (state === null) return;
    try { await chrome.runtime.sendMessage({ type: 'craigslistLoginStateObserved', loggedIn: state }); } catch (e) {}
  }

  // ---- overlay UI (mirrors fas-remove.js's bottom-right bar) ----
  let bar;
  function ensureBar() {
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'fas-craigslist-bar';
      bar.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:340px;' +
        'background:#1f2a24;color:#f3f5f2;border:1px solid #3c8c5a;border-radius:12px;padding:14px 16px;' +
        'font:14px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.4)';
      document.documentElement.appendChild(bar);
    }
    return bar;
  }
  function overlay(html) { ensureBar().innerHTML = html; }
  function overlayInfo(text) { overlay('<b>FindA.Sale</b><div style="margin-top:6px;font-size:13px;color:#cfe3d6">' + text + '</div>'); }

  // ---- queue-advance countdown (2026-08-31, parity with fas-content.js's FB countdown) ----
  // Purely cosmetic -- background.js's own CRAIGSLIST_QUEUE_ADVANCE_DELAY_MS pacing pause runs
  // regardless of this; it only reflects that same countdown via humanQueueDelay()'s one-way
  // 'fasQueueDelayStarted' notification, same pattern fas-content.js already ships for Facebook.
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
  function overlayError(step, msg) {
    try {
      const rl = /posting too rapidly|posting too fast/i.test(bodyText());
      const whyMap = {
        Images: 'Craigslist\'s photo upload either has not finished or did not accept the "done with images" click.',
        Publish: rl ? 'Craigslist\'s own posting limit page is showing ("posting too rapidly").' : 'After clicking publish the page stayed on the draft preview; Craigslist often does this when it wants phone or email verification.',
        Details: 'The posting form did not have a field the extension expected, or needs a value the item does not have.',
        Type: 'The "for sale by owner" choice was not on this screen.',
        Category: 'No matching for-sale category radio button was found on this screen.',
        Location: 'The "continue" button was not found on the location screen.',
        CopyFromPrevious: 'Craigslist\'s "copy from previous posting" screen did not respond to the skip button.',
        ChooseArea: 'The "continue" button was not found on the choose-area screen.'
      };
      FT('error', 'cl_stopped_' + step, 'Stopped on the ' + step + ' step: ' + (msg || 'something did not match.'), { step: step });
      FT('problem', {
        code: 'cl_stopped_' + String(step).toLowerCase(),
        title: 'Craigslist posting stopped on the ' + step + ' step',
        what: msg || 'Something on this Craigslist screen did not match what FindA.Sale expected.',
        why: whyMap[step] || 'The Craigslist page did not look the way the extension expects at this point.',
        next: step === 'Publish'
          ? 'FindA.Sale will not assume it posted. Check this listing on Craigslist yourself before posting it again.'
          : 'Nothing was published. Finish this posting yourself on this page, or reopen the extension to retry. The rest of the queue is untouched.',
        ctx: { step: step, rateLimited: rl }
      });
    } catch (e) { /* diagnostics must never block the existing overlay */ }
    overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Stopped on the <b>' + escapeHtml(step) +
      '</b> step: ' + escapeHtml(msg || 'something did not match.') +
      ' Nothing was published -- complete this posting yourself, or reopen the extension to try again.</div>' +
      button('fas-cl-close', 'Close', false));
    const c = document.getElementById('fas-cl-close'); if (c) c.onclick = () => bar && bar.remove();
  }
  // Verifies a real publish happened by waiting for the page to leave the pre-publish
  // "unpublished draft" preview state (?s=preview / the draft banner text) -- same
  // click-then-confirm shape as fas-content.js's FB publishedOk check. Not independently
  // observed against a real live Craigslist publish this session (that action is
  // irreversible and was deliberately never triggered during testing) -- same caveat the
  // shipped FB version already carries. Fails closed: if it can't confirm, doPreviewStep
  // reports "couldn't confirm" rather than claiming success.
  function waitForCraigslistPublish(timeoutMs) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let rateLimitReported = false; // ADDED 2026-09-17 -- report at most once per wait call
      const check = () => {
        // ADDED 2026-09-17 (S-EXT-CRAIGSLIST-RATE-LIMIT diagnostic round, Patrick live report --
        // "posting too rapidly" hit again around item 19 despite the batch cooldown) -- detect
        // Craigslist's own rate-limit page text so a hit gets logged with a real timestamp+index
        // instead of just looking like an ordinary stuck-on-preview timeout. Craigslist won't leave
        // this state on its own, so resolve false immediately rather than continuing to poll.
        const isRateLimited = /posting too rapidly|posting too fast/i.test(bodyText());
        if (isRateLimited) {
          if (!rateLimitReported) {
            rateLimitReported = true;
            FT('warn', 'rate_limited_on_publish', 'Craigslist showed its "posting too rapidly" limit after publish');
            // Fire-and-forget, not awaited -- must not slow down or change this poll's timing.
            try { chrome.runtime.sendMessage({ type: 'craigslistRateLimitHit', bodyTextSnippet: bodyText().slice(0, 300) }).catch(() => {}); } catch (e) {}
          }
          resolve(false);
          return;
        }
        const stillDraft = /s=preview/.test(location.search) || /unpublished draft/i.test(bodyText());
        // 1.0.90: "no longer a draft" is not proof of a publish (a phone/email wall or an error page is not a draft either). Only
        // Craigslist's own posting confirmation counts; a real publish navigates away and background.js's net records it.
        if (!stillDraft && isCraigslistPostedConfirmation()) { resolve(true); return; }
        if (Date.now() - startedAt >= timeoutMs) { resolve(false); return; }
        setTimeout(check, 400);
      };
      check();
    });
  }

  // Generic "did we leave this step" poller (BUG FIX 2026-08-19, S-EXT-BATCH, P1) -- same
  // poll-then-resolve shape as waitForCraigslistPublish above, but checks detectStep() instead of
  // the preview-specific draft signal, so it can be reused by any step whose "did it actually
  // advance" needs a real check instead of an assumed fixed pause. If the click DID cause a full
  // page navigation, this promise's own execution context is destroyed along with the old page --
  // that's fine, a fresh script instance runs start() again on the new page and this dead promise
  // is simply never resolved or awaited by anyone.
  function waitForStepChange(fromStep, timeoutMs) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const check = () => {
        if (detectStep() !== fromStep) { resolve(true); return; }
        if (Date.now() - startedAt >= timeoutMs) { resolve(false); return; }
        setTimeout(check, 400);
      };
      check();
    });
  }

  // BUG FIX 2026-09-08 (S-EXT-CRAIGSLIST-IMAGES-LAG, P0, live-confirmed root cause). Craigslist's
  // image-upload widget renders a <div role="progressbar" aria-valuenow="X" aria-valuemax="100">
  // inside the SAME <form> as the "done with images" submit button. Thumbnails appear in the grid
  // BEFORE this progressbar's aria-valuenow actually reaches aria-valuemax -- there is a real lag
  // between "thumbnail visible" and "upload actually finished server-side". Clicking "done with
  // images" during that gap causes Craigslist's own form to silently no-op the submit (no
  // navigation, no error) -- confirmed live this session on a real 10-photo listing: the
  // extension's own diagnostic reported a stall while a direct DOM query showed
  // aria-valuenow !== aria-valuemax at that moment; a manual click performed only once the bar
  // read 100/100 worked immediately and advanced to the review screen. More photos = longer
  // completion lag after thumbnails render (Patrick: seen on a 9-photo Craigslist listing, not on
  // lower-count Craigslist listings or on eBay's own, differently-paced upload pipeline). Bounded
  // poll, same 300ms-interval philosophy as fas-mercari.js's waitForSelector()/shipping-gate poll
  // (grep fas-mercari.js for "gateWaitStart" / "while (Date.now() - start < maxWaitMs)") -- kept
  // as a setTimeout-chained poll here to match this file's own existing waitForStepChange() /
  // waitForCraigslistPublish() style rather than mixing in a while-loop idiom. If no progressbar
  // is found at all after a short grace period (e.g. zero images, or Craigslist changes this
  // widget), treats "nothing found" as "nothing pending" rather than hanging forever -- never
  // blocks a listing that has nothing left to wait for.
  // BUG FIX 2026-09-16 (S-EXT-CRAIGSLIST-IMAGES-LAG-10PLUS, P0, Patrick-reported: publishing an
  // item with more than ~10 photos stalls on this step). ROOT CAUSE FOUND BY READING THE CODE --
  // the 2026-09-08 fix above only ever checked ONE progressbar (`document.querySelector`, singular,
  // first-match-only). Craigslist's real image-upload widget renders one <div role="progressbar">
  // PER PHOTO thumbnail, not one shared bar for the whole batch -- with a handful of photos the
  // race window between "the first bar's upload finishes" and "every bar's upload finishes" is
  // small enough that checking just the first one rarely mattered, but with 10+ photos that window
  // widens enough that this poller was resolving "done" while later photos were still uploading --
  // exactly the false-positive -> silent-no-op-click -> waitForStepChange timeout -> "Stopped on
  // the Images step" chain Patrick is seeing. Not independently re-confirmed against a live 10+
  // photo DOM capture this session (that would mean walking a real posting most of the way through
  // Craigslist's own flow) -- but querying every bar and requiring ALL of them done is strictly
  // safer than querying only the first regardless of whether Craigslist renders one bar per photo
  // or one shared bar: with a single bar this behaves identically to before, so there is no
  // regression risk either way. Same "no bar found -> short grace period -> nothing pending"
  // fallback kept as-is for the zero-images / widget-changed case.
  function waitForImagesUploadComplete(timeoutMs) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const NO_BAR_GRACE_MS = 1500;
      const check = () => {
        const bars = Array.from(document.querySelectorAll('[role="progressbar"]'));
        if (bars.length) {
          const allDone = bars.every((bar) => {
            const now = bar.getAttribute('aria-valuenow');
            const max = bar.getAttribute('aria-valuemax');
            return now != null && max != null && now !== '' && max !== '0' && now === max;
          });
          if (allDone) {
            resolve(true);
            return;
          }
        } else if (Date.now() - startedAt >= NO_BAR_GRACE_MS) {
          resolve(true);
          return;
        }
        if (Date.now() - startedAt >= timeoutMs) { resolve(false); return; }
        setTimeout(check, 300);
      };
      check();
    });
  }

  function button(id, label, primary) {
    return '<button id="' + id + '" style="margin-top:10px;margin-right:8px;padding:7px 12px;border-radius:8px;border:none;cursor:pointer;' +
      'font-weight:600;font-size:13px;background:' + (primary ? '#3c8c5a' : '#3a4842') + ';color:#fff">' + label + '</button>';
  }

  // ---- loop guard: never auto-submit the same step more than twice. A Craigslist validation
  // bounce (e.g. a too-short body) reloads the same step; without this the script would re-fill +
  // re-continue forever. sessionStorage survives same-origin full-page navigations within the
  // posting flow, and is cleared once the flow reaches the images step (end of automation). ----
  // 2026-10-19: a count only holds for 3 minutes and only for the extension version that wrote it. A tab left sitting on a bounced
  // step (the empty-description loop) kept "tried twice" forever, so even after the fix shipped the guard stopped before trying.
  // Stored as "count|timestamp|version"; the old bare number is treated as stale.
  const ATTEMPT_TTL_MS = 3 * 60 * 1000;
  function attemptVersion() { try { return chrome.runtime.getManifest().version; } catch (e) { return ''; } }
  function attemptCount(step) {
    try {
      const parts = String(sessionStorage.getItem('fasCLAttempt_' + step) || '').split('|');
      if (parts.length !== 3) return 0;
      if (parts[2] !== attemptVersion() || (Date.now() - Number(parts[1])) > ATTEMPT_TTL_MS) return 0;
      return Number(parts[0]) || 0;
    } catch (e) { return 0; }
  }
  function bumpAttempt(step) { sessionStorage.setItem('fasCLAttempt_' + step, (attemptCount(step) + 1) + '|' + Date.now() + '|' + attemptVersion()); }
  function clearAttempts() { ['subarea', 'type', 'cat', 'geoverify', 'chooseArea', 'edit', 'preview'].forEach((s) => sessionStorage.removeItem('fasCLAttempt_' + s)); }
  // True (and shows a stop message) when this step has already been auto-submitted twice without
  // Craigslist advancing -- hand it to the human instead of looping.
  function guardStop(step) {
    if (attemptCount(step) >= 2) {
      FT('problem', {
        code: 'cl_step_not_advancing_' + step,
        title: 'Craigslist did not move past the "' + step + '" step',
        what: 'FindA.Sale filled in this screen twice, but Craigslist kept showing it again.',
        why: 'Craigslist is probably rejecting something on this screen (a missing or invalid value). Trying a third time would just loop.',
        next: 'FindA.Sale stopped here and nothing was published. Look for a red error message on the page, fix it, and continue yourself.',
        ctx: { step: step }
      });
      overlayInfo('FindA.Sale filled this step but Craigslist did not move on. Please review and complete it yourself, then continue.');
      return true;
    }
    bumpAttempt(step);
    return false;
  }

  // ---- plain-HTML field + control helpers ----
  function setInputValue(el, value) {
    el.focus();
    el.value = String(value == null ? '' : value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function fileInput() {
    return document.querySelector('input[type="file"][accept*="image"]') || document.querySelector('input[type="file"]');
  }

  // Returns THIS radio's own label text, and only this radio's -- covers both markup patterns
  // Craigslist's classic forms use (label[for="id"] association, and label-wraps-input), and
  // deliberately does NOT trust an ambiguous container fallback. ROOT CAUSE FOUND BY READING THE
  // CODE (2026-08-29, round 12, S-EXT-CRAIGSLIST-CAT-ANTIQUES): this function used to be
  // diagnostic-only while the OLD radioByLabelText() below had its own, separate, buggy
  // container-scoping fallback (radio.closest('li') || radio.parentElement, with NO check that the
  // resulting container actually held only one radio). If Craigslist's real category-picker markup
  // has no per-row <li> wrapper and no label[for=id]/wrapping-label association -- i.e. a flat list
  // of radios sharing one parent -- that fallback's `row` resolves to the SAME shared container for
  // every radio on the page, so `row.textContent` is the concatenation of every category's label
  // text. `.indexOf(want) !== -1` then returns true on the very FIRST radio checked in DOM order
  // for ANY search target that appears anywhere on the page -- and Craigslist's for-sale category
  // list is alphabetical, so the first radio in DOM order is "antiques". This exactly explains the
  // symptom: every item, regardless of its mapped target category, lands on "antiques" -- and why
  // it was untouched by two prior rounds of fixing mapCraigslistCategory() itself, which was never
  // the broken part. Fix: only trust a row/container match when it is verified to contain EXACTLY
  // ONE radio (i.e. genuinely scoped to this radio alone); otherwise return '' rather than risk a
  // false match.
  function radioLabelTextFor(radio) {
    if (!radio) return '';
    const id = radio.id;
    if (id) {
      const lab = document.querySelector('label[for="' + id + '"]');
      if (lab) return norm(lab.textContent);
    }
    const wrappingLabel = radio.closest('label');
    if (wrappingLabel) return norm(wrappingLabel.textContent);
    const row = radio.closest('li') || radio.parentElement;
    if (row && row.querySelectorAll('input[type="radio"]').length === 1) return norm(row.textContent);
    return '';
  }
  // Find a radio (for-sale-by-owner / category list) whose OWN label -- via radioLabelTextFor's
  // guarded lookup above, never an ambiguous shared container -- contains `target`. BUG FIX
  // (2026-08-29, round 12): previously had its own separate, less-safe implementation (see
  // radioLabelTextFor's comment above for the confirmed failure mode that caused). Now the single
  // source of truth for "this radio's label text" is radioLabelTextFor, used consistently by both
  // real selection logic (this function) and diagnostic logging.
  function radioByLabelText(target) {
    const want = norm(target);
    if (!want) return null;
    const radios = Array.from(document.querySelectorAll('input[type="radio"]'));
    for (const radio of radios) {
      const text = radioLabelTextFor(radio);
      if (text && text.indexOf(want) !== -1) return radio;
    }
    return null;
  }
  function selectRadio(radio) {
    radio.checked = true;
    radio.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    radio.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function continueButton() {
    const nodes = Array.from(document.querySelectorAll('button, input[type="submit"], input[type="button"]'));
    const txt = (b) => norm(b.textContent || b.value);
    return nodes.find((b) => txt(b) === 'continue') || nodes.find((b) => txt(b).indexOf('continue') !== -1) || null;
  }
  function clickContinueOrThrow(step) {
    const btn = continueButton();
    if (!btn) throw hardError(step, 'Couldn\'t find the "continue" button to advance.');
    btn.click(); // plain-HTML form submit -> full page load; the script re-runs on the next step
  }

  // ---- FindA.Sale category -> Craigslist for-sale category (best-effort; default general) ----
  // FIXED 2026-10-05 (S-EXT-CRAIGSLIST-CATEGORY-MAP). This used to be a 20-rule SUBSTRING table, so
  // "Home & Garden" went to farm (the garden rule fired before household), "Video Games & Consoles" to
  // photo ("video"), "Skin Care" to sporting ("ski" inside "skin"), "Smart Watches" to arts ("art" inside
  // "smart"), and Baseball Gloves, Pet Supplies, Music and Pottery & Glass all fell to general. It now
  // matches WHOLE WORDS only (a word hidden inside another word can never decide) and has rules for the
  // categories that have a real home. barter / wanted / free stuff / garage sales are never chosen.
  // This stays the FALLBACK: when the backend resolver (craigslistCategoryResolver.ts) sends
  // craigslistCategoryId / craigslistCategoryPath, doCatStep() tries that first and only falls through to
  // this function on a miss. It still returns the same legacy label strings it always returned
  // ('sporting', 'household', 'general for sale', ...) plus new ones for the categories it could not
  // reach before ('bikes', 'bike parts', 'cds/dvd/vhs', 'computer parts', 'materials', 'business',
  // 'tickets', 'video gaming').
  function clNormText(s) {
    return String(s || '').toLowerCase().replace(/&amp;/g, '&').replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  // code -> [Craigslist tree title, radio-label candidates (most specific first), legacy fallback label].
  // The live posting form's radio wording is UNVERIFIED (see radioLabelTextFor), so each category carries
  // several spellings; clRadioForLabels() tries whole-word matches first, then the old substring tolerance.
  const CL_CATEGORIES = {
    ata: ['antiques', ['antiques'], 'antiques'],
    ppa: ['appliances', ['appliances'], 'appliances'],
    ara: ['arts+crafts', ['arts+crafts', 'arts & crafts', 'arts and crafts', 'arts'], 'arts'],
    baa: ['baby+kids', ['baby+kids', 'baby & kid', 'baby and kid', 'baby'], 'baby'],
    bar: ['barter', [], 'barter'],
    haa: ['beauty+hlth', ['beauty+hlth', 'beauty & health', 'beauty and health', 'health and beauty', 'health & beauty', 'beauty'], 'health and beauty'],
    bip: ['bike parts', ['bike parts', 'bicycle parts'], 'bike parts'],
    bia: ['bikes', ['bikes', 'bicycles'], 'bikes'],
    bka: ['books', ['books'], 'books'],
    bfa: ['business', ['business', 'business/commercial'], 'business'],
    ema: ['cds/dvd/vhs', ['cds / dvds / vhs', 'cds/dvd/vhs', 'cds, dvd, vhs', 'cd/dvd', 'dvd'], 'cds/dvd/vhs'],
    moa: ['cell phones', ['cell phones', 'cell phone', 'mobile phones'], 'cell phones'],
    cla: ['clothes+acc', ['clothes+acc', 'clothing & accessories', 'clothing and accessories', 'clothing', 'clothes'], 'clothing'],
    cba: ['collectibles', ['collectibles'], 'collectibles'],
    syp: ['computer parts', ['computer parts'], 'computer parts'],
    sya: ['computers', ['computers'], 'computers'],
    ela: ['electronics', ['electronics'], 'electronics'],
    gra: ['farm+garden', ['farm+garden', 'farm & garden', 'farm and garden', 'farm'], 'farm'],
    zip: ['free stuff', [], 'free stuff'],
    fua: ['furniture', ['furniture'], 'furniture'],
    gms: ['garage sales', [], 'garage sales'],
    foa: ['general', ['general for sale', 'general'], 'general for sale'],
    hsa: ['household', ['household', 'household items'], 'household'],
    jwa: ['jewelry', ['jewelry'], 'jewelry'],
    maa: ['materials', ['materials', 'building materials'], 'materials'],
    msa: ['music instr', ['music instr', 'musical instruments', 'musical instrument', 'instruments'], 'musical instruments'],
    pha: ['photo+video', ['photo+video', 'photo & video', 'photo and video', 'photo'], 'photo'],
    sga: ['sporting', ['sporting goods', 'sporting'], 'sporting'],
    tia: ['tickets', ['tickets'], 'tickets'],
    tla: ['tools', ['tools'], 'tools'],
    taa: ['toys+games', ['toys+games', 'toys & games', 'toys and games', 'toys'], 'toys'],
    vga: ['video gaming', ['video gaming', 'video games', 'video game'], 'video gaming'],
    waa: ['wanted', [], 'wanted'],
    // autos (reachable only from the backend resolver, which reads the eBay CATEGORY text, never a title)
    sna: ['atvs/utvs/snow', ['atv/utv/sno', 'atvs/utvs/snow', 'atv', 'snow'], 'atvs/utvs/snow'],
    pta: ['auto parts', ['auto parts'], 'auto parts'],
    wta: ['auto wheels & tires', ['auto wheels & tires', 'wheels & tires', 'wheels+tires', 'wheels and tires', 'wheels'], 'auto wheels & tires'],
    ava: ['aviation', ['aviation'], 'aviation'],
    bpa: ['boat parts', ['boat parts'], 'boat parts'],
    boo: ['boats', ['boats'], 'boats'],
    cta: ['cars+trucks', ['cars+trucks', 'cars & trucks', 'cars and trucks'], 'cars+trucks'],
    hva: ['heavy equipment', ['heavy equipment', 'heavy equip'], 'heavy equipment'],
    mpa: ['motorcycle parts', ['motorcycle parts'], 'motorcycle parts'],
    mca: ['motorcycles', ['motorcycles'], 'motorcycles'],
    rva: ['RVs', ['rvs', 'rv'], 'rvs'],
    tra: ['trailers', ['trailers'], 'trailers']
  };
  // Never selected, whatever the input: not places a normal item belongs.
  const CL_NEVER_CATEGORY_CODES = ['bar', 'waa', 'zip', 'gms'];
  // Ordered, whole-word rules for the keyword FALLBACK (first match wins; specific before generic).
  // Patterns run against clNormText() output: lower case, "&" -> "and", every other symbol -> one space.
  const CL_FALLBACK_RULES = [
    ['video games?|video game consoles?|game consoles?|nintendo|playstation|xbox|sega|atari', 'vga'],
    ['smart ?watch(es)?|wearables?|fitness trackers?', 'ela'],
    ['antiques?', 'ata'],
    ['appliances?', 'ppa'],
    ['skin ?care|health|beauty|cosmetics?|makeup|fragrances?|perfumes?|hair care', 'haa'],
    ['baby|babies|infants?|toddlers?|nursery|kids|children|child', 'baa'],
    ['bike parts?|bicycle parts?|cycling parts?|bicycle components?', 'bip'],
    ['bikes?|bicycles?|cycling', 'bia'],
    ['books?|magazines?|novels?|textbooks?', 'bka'],
    ['cell phones?|smartphones?|iphones?|android|mobile phones?', 'moa'],
    ['musical instruments?|instruments?|guitars?|pianos?|violins?|drums?|pro audio|amplifiers?', 'msa'],
    ['sports mem|fan shop|memorabilia|collectibles?|collectables?|coins?|stamps?|trading cards?|paper money|tobacciana', 'cba'],
    ['movies?|dvds?|cds?|vinyl|records?|music|vhs|blu ray', 'ema'],
    ['martial arts', 'sga'],
    ['arts?|crafts?|artwork|paintings?|sewing|knitting|crochet|scrapbooking|art supplies', 'ara'],
    ['computer parts?|computer components?|computer accessories|printers?|keyboards?|hard drives?', 'syp'],
    ['computers?|laptops?|desktops?|monitors?|tablets?', 'sya'],
    ['photo|photography|cameras?|camcorders?|lenses|lens|binoculars?|telescopes?', 'pha'],
    ['electronics?|tvs?|televisions?|stereos?|speakers?|headphones?|audio|gps', 'ela'],
    ['yard garden and outdoor living|lawn and garden|gardening|lawn mowers?|farm|plants?|mowers?|patio|lawn|yard', 'gra'],
    ['building materials?|lumber|flooring|plumbing|roofing|insulation|building supplies', 'maa'],
    ['business and industrial|industrial|commercial|restaurant equipment|laboratory', 'bfa'],
    ['tickets and experiences|event tickets|concert tickets', 'tia'],
    ['home and garden|home decor|decor|kitchen|linens?|cookware|dinnerware|dining|pottery|glassware|glass|lamps?|lighting|candles?|rugs?|bedding', 'hsa'],
    ['furniture|couch(es)?|sofas?|tables?|chairs?|desks?|dressers?|beds?|cabinets?|bookcases?|ottomans?|stools?|bench(es)?', 'fua'],
    ['jewel(ry|lery)|watch(es)?|rings?|necklaces?|bracelets?|earrings?|pendants?|brooch(es)?|cufflinks?', 'jwa'],
    ['sporting|sports?|fitness|exercise|golf|skis?|skiing|snowboards?|fishing|baseball|softball|basketball|football|soccer|hockey|tennis|camping|hiking|hunting|archery|gloves and mitts', 'sga'],
    ['clothing|clothes|apparel|shoes?|accessories|jackets?|dress(es)?|handbags?|purses?|boots?|sneakers?|hats?|scarves|jeans|shirts?', 'cla'],
    ['tools?|drills?|saws?|wrench(es)?|hardware', 'tla'],
    ['toys?|games?|puzzles?|lego|dolls?|action figures?|hobbies', 'taa'],
    ['home|household', 'hsa'],
    ['pet supplies|pets?|aquariums?|fish and aquariums|dog supplies|cat supplies', 'foa'],
    ['garden', 'gra']
  ].map((r) => [new RegExp('\\b(?:' + r[0] + ')\\b'), r[1]]);
  function mapCraigslistCategoryCode(category) {
    const c = clNormText(category);
    if (!c) return 'foa';
    for (const rule of CL_FALLBACK_RULES) { if (rule[0].test(c)) return rule[1]; }
    return 'foa';
  }
  function mapCraigslistCategory(category) {
    const code = mapCraigslistCategoryCode(category);
    return (CL_CATEGORIES[code] && CL_CATEGORIES[code][2]) || 'general for sale';
  }

  // ---- backend-resolved category (DOM helpers) ----
  // S-EXT-CRAIGSLIST-CATEGORY-MAP (2026-10-05): the backend (craigslistCategoryResolver.ts) will send
  // item.craigslistCategoryId (3-letter code), item.craigslistCategoryPath ("for sale > sporting") and
  // item.craigslistCategorySource. Absent / null is normal (older payloads, or no safe mapping): every
  // helper below tolerates that and returns null so doCatStep() falls through to mapCraigslistCategory().
  function clLoose(s) {
    return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function clBackendCategoryPick(item) {
    if (!item) return null;
    let code = String(item.craigslistCategoryId == null ? '' : item.craigslistCategoryId).trim().toLowerCase();
    const pathText = String(item.craigslistCategoryPath || '').trim();
    const parts = pathText.split('>').map((x) => x.trim()).filter(Boolean);
    const leafTitle = parts.length ? parts[parts.length - 1].toLowerCase() : '';
    if (!CL_CATEGORIES[code]) {
      code = '';
      if (leafTitle) {
        for (const k of Object.keys(CL_CATEGORIES)) { if (CL_CATEGORIES[k][0].toLowerCase() === leafTitle) { code = k; break; } }
      }
    }
    if (code && CL_NEVER_CATEGORY_CODES.indexOf(code) !== -1) return null;
    let labels = code ? CL_CATEGORIES[code][1].slice() : [];
    if (!code && leafTitle) labels = [leafTitle];
    else if (leafTitle && labels.indexOf(leafTitle) === -1) labels.push(leafTitle);
    if (!labels.length) return null;
    return { code: code || null, labels: labels, path: pathText || null, source: item.craigslistCategorySource || null };
  }
  // Finds the radio for the first label that matches: pass 1 whole-word over the radio's own label text
  // (spelling-tolerant: "+", "&", "/" are treated as separators), pass 2 the old plain-substring tolerance.
  function clRadioForLabels(labels) {
    const radios = Array.from(document.querySelectorAll('input[type="radio"]'));
    if (!radios.length || !labels || !labels.length) return null;
    const texts = radios.map((r) => clLoose(radioLabelTextFor(r)));
    for (const label of labels) {
      const want = clLoose(label);
      if (!want) continue;
      const re = new RegExp('(^| )' + want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '( |$)');
      for (let i = 0; i < radios.length; i++) { if (texts[i] && re.test(texts[i])) return radios[i]; }
    }
    for (const label of labels) { const r = radioByLabelText(label); if (r) return r; }
    return null;
  }
  function clRecordCategoryMap(diag) {
    try {
      console.log('[FAS Craigslist] Category mapped ' + (diag.used === 'backend'
        ? 'by FindA.Sale: id ' + ((diag.backend && diag.backend.id) || '-') + ' (' + ((diag.backend && diag.backend.source) || 'no source') + ') "' + ((diag.backend && diag.backend.path) || '-') + '"'
        : 'by the keyword fallback: "' + diag.fallbackTarget + '"') +
        ' -> radio "' + diag.radioLabel + '"' + (diag.usedGeneralFallback ? ' (general for sale fallback)' : ''));
    } catch (e) { /* diagnostic only */ }
    try {
      const p = chrome.storage.local.set({ fasCraigslistLastCategoryMap: diag });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* best-effort diagnostic */ }
  }

  // ---- photo injection (reuses the worker's cross-origin fetchPhotos, same as fas-content.js) ----
  async function injectPhotos(urls) {
    if (!urls || !urls.length) return false;
    let resp;
    try { resp = await chrome.runtime.sendMessage({ type: 'fetchPhotos', urls }); } catch (e) { return false; }
    if (!resp || !resp.ok || !resp.dataUrls || !resp.dataUrls.length) return false;
    const input = fileInput();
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

  // ---- posted-confirmation detection (S-EXT-CRAIGSLIST-STALL round 4, 2026-08-29) ----
  // Craigslist's REAL post-publish confirmation page lives at post.craigslist.org/k/<key1>/<key2>
  // -- SAME ORIGIN as the rest of this posting flow, confirmed live this session by directly
  // reading location.href + document.body.innerText against a real completed post (href was
  // "https://post.craigslist.org/k/1toQtDedSdub691crYUtBT/mQagP", title "kalamazoo | posting
  // confirmation"). The regional-subdomain URL shown in the page's own "View your post at ..."
  // line is only hyperlink TEXT, never this page's own address -- round 2/3's background.js
  // cross-origin re-navigation net was built around that wrong premise and its CRAIGSLIST regex
  // has never actually matched anything real. Two independent signals are required before this
  // is treated as the posted-confirmation state (same "don't guess past an unrecognized page"
  // discipline the rest of this file already uses): the URL shape AND page-copy text Craigslist
  // uses on this exact screen. Logged either way so a live console watch can tell "detected, both
  // signals matched" apart from "URL looked right but copy didn't match -- not treated as
  // posted-confirmation" if Craigslist ever changes this page's wording.
  // BROADENED (2026-08-29, S-EXT-CRAIGSLIST-DUP round 2 -- live console evidence: two DIFFERENT
  // real /k/ confirmation URLs both hit the "expected page copy was not found" warning tonight,
  // despite round 4's 3-phrase list having been confirmed live against a real completed post
  // earlier this session. Read in full before changing this again: full URL-only trust was
  // considered and REJECTED -- the round-7 comment on isCraigslistPhoneVerificationStep() above
  // documents a CONFIRMED live case of Craigslist's phone-verification wall sharing this EXACT
  // bare /k/<key1>/<key2> URL shape with no distinguishing query string, so URL alone cannot
  // safely stand in for "really posted" (it would mark an item listed/advance the queue while a
  // human still has to enter a phone code -- worse than the current bug). The balanced fix kept
  // the text/title gate but made it far less brittle two ways: (1) many more plausible phrasings
  // instead of 3 exact ones, since Craigslist's real wording is not independently re-observable
  // from static reading alone, and (2) the page's own <title> is now a second, independent
  // signal -- this file's own round-4 comment above (search "posting confirmation") already
  // recorded a real completed post's title as "kalamazoo | posting confirmation", so that phrase
  // is cross-referenced FROM this file's own prior live evidence, not a new guess. Either signal
  // alone is now enough (OR, same permissiveness philosophy as the original 3-phrase OR, just a
  // bigger net). If this round's console capture STILL shows the warning, the warning itself now
  // logs the real title + a body-text sample so the actual current copy is visible directly
  // instead of just "not found" -- that capture should replace guessed phrasings with the real
  // ones next round.
  function isCraigslistPostedConfirmation() {
    const urlMatch = location.hostname === 'post.craigslist.org' && /^\/k\//.test(location.pathname);
    if (!urlMatch) return false;
    // 1.0.90: a phone or email verification wall can show posting-management phrases too; it is never a confirmation.
    if (isCraigslistPhoneVerificationStep()) return false;
    const text = bodyText().toLowerCase();
    const title = (document.title || '').toLowerCase();
    // 1.0.90: strong signals only. Generic phrases ("view posting", "post another", "edit your post", "manage your post",
    // "delete this posting", "email a link to this posting") also appear on other posting-flow pages and no longer count.
    const textSignals = [
      'thanks for posting',
      'thank you for posting',
      'view your post at',
      'view your ad at',
      'your posting is now live',
      'is now posted',
      'has been posted',
      'posting published',
      'successfully posted'
    ];
    const textMatch = textSignals.some((s) => text.indexOf(s) !== -1);
    const titleMatch = title.indexOf('posting confirmation') !== -1;
    if (textMatch || titleMatch) {
      console.log('[FAS Craigslist] posted-confirmation detected -- url=' + location.pathname +
        ' textSignal=' + (textMatch ? 'matched' : 'no') + ' titleSignal=' + (titleMatch ? 'matched' : 'no'));
      return true;
    }
    console.log('[FAS Craigslist] URL looked like a posting confirmation (' + location.pathname +
      ') but expected page copy was not found -- NOT treating this as posted-confirmation. ' +
      'title="' + (document.title || '') + '" bodyTextSample="' + text.slice(0, 400).replace(/\s+/g, ' ') + '"');
    return false;
  }

  // ---- copy-from-previous-posting prompt detection (S-EXT-CRAIGSLIST-STALL round 5, 2026-08-29)
  // ----
  // After round 4's "Post another" click succeeds, Craigslist can insert its OWN "copy from your
  // previous posting" convenience screen before opening a fresh posting form -- SAME URL SHAPE as
  // the real posted-confirmation page (post.craigslist.org/k/<key1>/<key2>), but with a
  // `?s=copyfromanother` query string this time. Confirmed live this session by directly reading
  // location.href + document.title + document.body.innerText against the real screen (href ended
  // in "?s=copyfromanother", title "kalamazoo | copy from previous", body asking to "Re-use
  // selected data from your previous posting ..." with same_area/same_loc/same_category/
  // same_address checkboxes, all checked by default -- this is Craigslist's OWN UI, not ours).
  // The category/region/location/address shown here are whatever the PREVIOUS unrelated posting
  // used, not derived from the item currently being posted -- if "re-use selected data" were
  // clicked as-is, a new item would silently inherit a stale, likely-wrong category (and
  // potentially stale region/location/address too). Two independent signals required before this
  // is treated as the copy-from-previous state, same discipline as isCraigslistPostedConfirmation()
  // above: the URL shape AND either the query-string flag or the page's own prompt copy, so a
  // future Craigslist wording change doesn't silently break detection.
  function isCraigslistCopyFromPreviousPrompt() {
    const urlMatch = location.hostname === 'post.craigslist.org' && /^\/k\//.test(location.pathname);
    if (!urlMatch) return false;
    const search = location.search.toLowerCase();
    const text = bodyText().toLowerCase();
    const signalMatch = search.indexOf('copyfromanother') !== -1 ||
      text.indexOf('re-use selected data from your previous posting') !== -1;
    if (signalMatch) {
      console.log('[FAS Craigslist] copy-from-previous-posting prompt detected -- url=' + location.pathname + location.search);
      return true;
    }
    return false;
  }

  // ---- choose-area confirmation screen detection (S-EXT-CRAIGSLIST-STALL round 6, 2026-08-29)
  // ----
  // A THIRD, previously-unhandled screen seen in the "Post another" continuation flow: Craigslist
  // sometimes re-asks which region to post to. SAME URL SHAPE as the posted-confirmation and
  // copy-from-previous screens (post.craigslist.org/k/<key1>/<key2>), this time with a `?s=area`
  // query string. Confirmed live this session by directly reading location.href + document.title
  // + document.body.innerText against the real screen: href ended in "?s=area", title
  // "kalamazoo | choose area", body asking "which city / area would you like to post to?" with
  // the account's real region (kalamazoo, MI) already shown as the selected/displayed value above
  // a single <select id="ui-id-1" name="n"> region picker and a single <button>continue</button>
  // -- no radios, no map/leaflet element on this screen (confirmed via
  // document.querySelector('#map, .leaflet-container, [class*=map]') returning nothing). This is
  // a DIFFERENT, simpler step than the ?s=geoverify "confirm street address" step (#xstreet0)
  // handled by doGeoverifyStep above -- don't confuse the two. Two independent signals required
  // before this is treated as the choose-area state, same discipline as
  // isCraigslistCopyFromPreviousPrompt() above: the URL shape (?s=area, exact and unambiguous)
  // AND the page's own prompt copy, so a future Craigslist wording change doesn't silently break
  // detection.
  function isCraigslistChooseAreaStep() {
    const urlMatch = location.hostname === 'post.craigslist.org' && /^\/k\//.test(location.pathname) &&
      location.search.toLowerCase().includes('s=area');
    if (!urlMatch) return false;
    const text = bodyText().toLowerCase();
    const textMatch = text.indexOf('which city / area would you like to post to') !== -1;
    if (textMatch) {
      console.log('[FAS Craigslist] choose-area step detected -- url=' + location.pathname + location.search);
      return true;
    }
    console.log('[FAS Craigslist] URL looked like the choose-area step (' + location.pathname + location.search +
      ') but expected page copy was not found -- NOT treating this as choose-area.');
    return false;
  }

  // ---- phone-verification wall detection (informational only, round 8 fix,
  // S-EXT-CRAIGSLIST-STALL round 7) ----
  // CONFIRMED LIVE GAP this round: a real item sat at post.craigslist.org/k/<key1>/<key2> whose
  // body text (independently queried) unambiguously matched isCraigslistPostedConfirmation()'s
  // "thanks for posting" signal, yet the console showed repeated "expected page copy was not
  // found" warnings and doPostedStep() never fired -- zero CRAIGSLIST MarketplaceListingJob rows
  // exist for this item despite it being genuinely live. Most likely explanation: Craigslist's own
  // phone-verification wall (its help docs confirm "some postings may require phone verification")
  // showed at this SAME URL first. Craigslist's real markup for this wall was not reachable to
  // inspect live this session, so this is built defensively off body-copy signals, same two-signal
  // (now three-signal) discipline as every other /k/-URL-shape detector in this file
  // (isCraigslistPostedConfirmation, isCraigslistCopyFromPreviousPrompt,
  // isCraigslistChooseAreaStep above) -- requires "phone" AND a verify/verification signal AND
  // "code" all present so an unrelated page mentioning only one of those words in passing never
  // false-positives into a stall message. This NEVER fills in or submits anything -- entering a
  // real phone code requires a real human with a real phone; it only makes the stall visible
  // instead of silent (see doPhoneVerificationStep() below).
  function isCraigslistPhoneVerificationStep() {
    if (location.hostname !== 'post.craigslist.org') return false;
    const text = bodyText().toLowerCase();
    const hasPhoneSignal = text.indexOf('phone') !== -1;
    const hasVerifySignal = text.indexOf('verify') !== -1 || text.indexOf('verification') !== -1;
    const hasCodeSignal = text.indexOf('code') !== -1;
    if (hasPhoneSignal && hasVerifySignal && hasCodeSignal) {
      console.log('[FAS Craigslist] phone-verification wall detected (best-effort text match) -- url=' + location.pathname + location.search);
      return true;
    }
    return false;
  }

  // ---- step detection: unambiguous DOM anchors first (PostingTitle = edit form, file input =
  // images), then the ?s= URL param / page copy for the radio-list steps. ----
  function detectStep() {
    // DIAGNOSTIC (2026-08-29, S-EXT-CRAIGSLIST-ROUND-11): logs every step-detection evaluation so it's
    // visible in the console whether the category-picker step is ever actually reached at all during a
    // "Post another" continuation post specifically (vs. only on the very first post of a session).
    console.log('[FAS Craigslist DIAG] detectStep evaluating: ' + location.pathname + location.search);
    const s = norm(new URLSearchParams(location.search).get('s'));
    // BUG FIX 2026-09-17 (S-EXT-CRAIGSLIST-RATE-LIMIT round 2, Patrick live report -- the
    // isRateLimited check added earlier today only fires from inside waitForCraigslistPublish()
    // after a Publish-button click, but Craigslist actually shows "You are posting too rapidly..."
    // at a completely different checkpoint, `?s=postcount`, which this function didn't recognize
    // at all -- it fell through to 'unknown' and run()'s default branch showed the misleading
    // "Ready to autofill" toast directly on top of the block page (confirmed live via screenshot,
    // twice, both times at item 21). Checked FIRST, before any other step match, so a page that
    // happens to also match a later check (unlikely, but not provably impossible) can't shadow it.
    // Matches on the URL param primarily; the body-text regex (same one waitForCraigslistPublish
    // already uses) is a fallback in case Craigslist shows this block under a different `?s=` value.
    if (s === 'postcount' || /posting too rapidly|posting too fast/i.test(bodyText())) return 'rateLimited';
    if (q('#PostingTitle') || q('input[name="PostingTitle"]')) return 'edit';
    if (fileInput()) return 'images';
    if (s === 'type' || radioByLabelText('for sale by owner') || /what type of posting/i.test(bodyText())) return 'type';
    if (s === 'cat' || radioByLabelText('general for sale')) return 'cat';
    if (s === 'geoverify' || (q('#xstreet0') && (q('#postal_code') || q('input[name="postal"]')))) return 'geoverify';
    if (s === 'preview' || bodyText().toLowerCase().indexOf('unpublished draft') !== -1) return 'preview';
    if (isCraigslistCopyFromPreviousPrompt()) return 'copyFromPrevious';
    if (isCraigslistPostedConfirmation()) return 'posted';
    if (isCraigslistPhoneVerificationStep()) return 'phoneVerification';
    if (isCraigslistChooseAreaStep()) return 'chooseArea';
    if (s === 'subarea' || s === 'area') return 'subarea';
    return 'unknown';
  }

  // ---- per-step handlers ----
  async function doTypeStep() {
    FT('step', 'Choosing the posting type: for sale by owner', 'Craigslist first asks what kind of posting this is; items from FindA.Sale are for-sale-by-owner posts.');
    overlay('<b>FindA.Sale</b> - choosing "for sale by owner"...');
    const radio = radioByLabelText('for sale by owner');
    if (!radio) throw hardError('Type', 'Couldn\'t find the "for sale by owner" option on this Craigslist screen.');
    selectRadio(radio);
    await humanPause(500, 900);
    FT('ok', 'Selected "for sale by owner"');
    clickContinueOrThrow('Type');
  }

  async function doCatStep(item) {
    FT('step', 'Choosing the Craigslist category', 'Craigslist files each post under a for-sale category; FindA.Sale uses the category matched for this item and falls back to a keyword match, then "general for sale".', { itemCategory: item.category || '' });
    overlay('<b>FindA.Sale</b> - choosing a category...');
    const target = mapCraigslistCategory(item.category);
    // DIAGNOSTIC (2026-08-29, S-EXT-CRAIGSLIST-ROUND-11, Patrick-directed): DB-confirmed correct
    // item.category values (e.g. "Toys & Hobbies", "Musical Instruments & Gear") but every real post
    // tonight landed under "antiques - by owner" regardless of the actual item.
    // mapCraigslistCategory() itself is separately confirmed correct for these cases -- this
    // instrumentation is pure diagnostic, no logic change, so the next live run shows exactly where
    // between "target computed" and "the actual radio Craigslist ends up posting under" the mismatch
    // happens (not reached at all / found but mis-clicked / no fresh category picker on continuation
    // posts at all).
    console.log('[FAS Craigslist DIAG] doCatStep: item.category="' + item.category + '" mappedTarget="' + target + '"');
    // DIAGNOSTIC (2026-08-29, round 12): dumps every radio's own resolved label text on this page --
    // directly confirms or refutes the round-12 root-cause theory (radioLabelTextFor previously
    // falling back to a shared, all-categories-text container) on the next live run.
    console.log('[FAS Craigslist DIAG] doCatStep: radios on page=' +
      Array.from(document.querySelectorAll('input[type="radio"]')).map((r) => '"' + radioLabelTextFor(r) + '"').join(', '));
    // S-EXT-CRAIGSLIST-CATEGORY-MAP (2026-10-05): prefer the category the backend resolved
    // (item.craigslistCategoryId / craigslistCategoryPath; absent on older payloads), then fall through
    // to mapCraigslistCategory() EXACTLY as before on any miss (no backend field, unknown code, no
    // matching radio, or any error). Wrapped in try/catch so new code can never break the step.
    let radio = null;
    let backendPick = null;
    let usedBackend = false;
    try {
      backendPick = clBackendCategoryPick(item);
      if (backendPick) { radio = clRadioForLabels(backendPick.labels); usedBackend = !!radio; }
    } catch (e) {
      console.warn('[FAS Craigslist] backend category pick failed -- using the keyword fallback:', e && e.message);
      radio = null;
      usedBackend = false;
    }
    if (!radio) radio = radioByLabelText(target);
    if (!radio) {
      // The fallback's own category may use a spelling the old plain substring cannot see ("bikes",
      // "cds/dvd/vhs", ...): try its label candidates before giving up to general.
      try {
        const fbCode = mapCraigslistCategoryCode(item.category);
        if (fbCode && CL_CATEGORIES[fbCode] && CL_NEVER_CATEGORY_CODES.indexOf(fbCode) === -1) radio = clRadioForLabels(CL_CATEGORIES[fbCode][1]);
      } catch (e) { radio = null; }
    }
    let usedGeneralFallback = false;
    if (!radio && target !== 'general for sale') { radio = radioByLabelText('general for sale'); usedGeneralFallback = true; }
    if (!radio) throw hardError('Category', 'Couldn\'t find a for-sale category to select on this Craigslist screen.');
    try {
      clRecordCategoryMap({
        at: new Date().toISOString(),
        itemId: (item && item.id) || null,
        category: (item && item.category) || null,
        used: usedBackend ? 'backend' : (usedGeneralFallback ? 'general' : 'fallback'),
        backend: backendPick ? { id: (item && item.craigslistCategoryId) || backendPick.code, path: backendPick.path, source: backendPick.source, labels: backendPick.labels, radioFound: usedBackend } : null,
        fallbackTarget: target,
        usedGeneralFallback: usedGeneralFallback,
        radioLabel: radioLabelTextFor(radio),
        radioLabelsOnPage: Array.from(document.querySelectorAll('input[type="radio"]')).slice(0, 80).map((r) => radioLabelTextFor(r))
      });
    } catch (e) { /* diagnostic only */ }
    FT(usedGeneralFallback ? 'warn' : 'info', usedGeneralFallback ? 'category_general_fallback' : 'category_chosen', 'Category radio chosen: "' + radioLabelTextFor(radio) + '" (' + (usedBackend ? 'matched by FindA.Sale' : usedGeneralFallback ? 'no specific match, used general for sale' : 'keyword fallback') + ')', { used: usedBackend ? 'backend' : (usedGeneralFallback ? 'general' : 'fallback'), itemCategory: item.category || '' });
    console.log('[FAS Craigslist DIAG] doCatStep: radio found=' + !!radio + ' usedGeneralFallback=' + usedGeneralFallback + ' radioLabelText="' + radioLabelTextFor(radio) + '"');
    selectRadio(radio);
    await humanPause(500, 900);
    console.log('[FAS Craigslist DIAG] doCatStep: checked state after select=' + radio.checked + ' label="' + radioLabelTextFor(radio) + '"');
    if (!radio.checked) FT('warn', 'category_not_checked', 'The category radio did not stay selected after clicking it');
    else FT('ok', 'Category selected');
    clickContinueOrThrow('Category');
  }

  async function doGeoverifyStep(item) {
    FT('step', 'Confirming the sale location', 'Craigslist asks for the street, city and ZIP of the item so buyers nearby can find it.', { hasStreet: !!(item.saleAddress || item.address), hasCity: !!(item.saleCity || item.city || item.geographicArea), hasZip: !!(item.saleZip || item.zip || item.postal || item.postalCode) });
    overlay('<b>FindA.Sale</b> - confirming the sale location...');
    const street = q('#xstreet0');
    if (street && (item.saleAddress || item.address)) setInputValue(street, item.saleAddress || item.address);
    const city = q('#city');
    const cityVal = item.saleCity || item.city || item.geographicArea;
    if (city && cityVal) setInputValue(city, cityVal);
    const postal = q('#postal_code') || q('input[name="postal"]');
    const postalVal = item.saleZip || item.zip || item.postal || item.postalCode;
    if (postal && postalVal) setInputValue(postal, String(postalVal));
    await humanPause(500, 900);
    FT('ok', 'Location filled in');
    clickContinueOrThrow('Location');
  }

  // Craigslist "cds / dvds / vhs" requires select[name="media_type"] (live-verified 2026-10-08):
  // 1=cd, 2=vinyl, 9=other audio, 11=blu-ray, 12=dvd, 13=vhs, 19=other video. First rule hit wins.
  function clMediaTypeFor(item) {
    const hay = [item && item.title, item && item.category, item && item.description]
      .map((x) => (x == null ? '' : String(x))).join(' ').toLowerCase();
    const rules = [
      [/\b(blu[\s-]?rays?)\b/, '11'],
      [/\b(vhs|video\s*cassettes?)\b/, '13'],
      [/\bdvds?\b/, '12'],
      [/\b(vinyl|lps?|records?|45\s*rpm|33\s*rpm)\b|\b12\s*(?:"|''|inch|in)(?=\W|$)/, '2'],
      [/\b(cds?|compact\s*discs?)\b/, '1'],
      [/\b(cassettes?|tapes?|8[\s-]?tracks?|audio)\b/, '9'],
      [/\b(movies?|films?|video|tv\s*series|seasons?)\b/, '19'],
    ];
    for (const r of rules) { if (r[0].test(hay)) return r[1]; }
    return '9';
  }

  async function doEditStep(item) {
    overlay('<b>FindA.Sale</b> - filling the posting form...');
    FT('step', 'Entering the title', 'The title is the first thing buyers see on Craigslist.', { titleLen: String(item.title || '').length });
    const title = q('#PostingTitle') || q('input[name="PostingTitle"]');
    if (!title) throw hardError('Details', 'Couldn\'t find the posting Title field.');
    setInputValue(title, item.title);

    // BUG FIX (2026-08-29, round 12, S-EXT-CRAIGSLIST-DUP): price/geo/postal below used to be
    // "fill ONLY when the item carries the data", silently trusting whatever the field already held
    // otherwise -- a "fill only if present" pattern that, if the form handed to this step is ever NOT
    // genuinely empty (browser autofill, or Craigslist's own remembered value from the prior item on
    // this same tab/session -- Fix D above hardens the copy-from-previous "skip" path but doesn't
    // guarantee every individual field came back blank), would silently submit a prior item's price
    // or location under the current item's title/description. Still never INVENTS a value for an
    // item that has none (same intent as the original comment) -- it now actively clears the field to
    // '' in that case instead of leaving whatever was already there.
    FT('step', 'Entering the price and location', 'Buyers filter by price and area. A value is only filled when the item has one; a missing value clears the field so a previous item\'s price or place cannot carry over.', { hasPrice: item.price != null && isFinite(Number(item.price)) });
    const price = q('input[name="price"]') || q('#price');
    if (price) {
      const hasPrice = item.price != null && isFinite(Number(item.price));
      setInputValue(price, hasPrice ? String(Math.max(0, Math.round(Number(item.price)))) : '');
    }

    const geo = q('#geographic_area') || q('input[name="geographic_area"]');
    const geoVal = item.geographicArea || item.city || item.saleCity;
    if (geo) setInputValue(geo, geoVal || '');
    const postal = q('#postal') || q('input[name="postal"]');
    const postalVal = item.postal || item.postalCode || item.zip || item.saleZip;
    if (postal) setInputValue(postal, postalVal || '');

    // Reply-option email (2026-08-06, live-verified selector against a real
    // post.craigslist.org edit-details page: input[name="FromEMail"], no id, no login
    // required -- Craigslist accepts guest posts, it just needs a real email here for its
    // own mail-relay/confirmation. Filled from the organizer's own account email (data we
    // already have) -- never invents one, same rule as the location fields above. Deliberately NOT
    // cleared when absent (round 12, unlike price/geo/postal above): an empty FromEMail is far more
    // likely to block the whole post outright (Craigslist requires a contact email) than to produce a
    // wrong-but-plausible-looking duplicate, so leaving Craigslist's own remembered default here is
    // the safer failure mode, not a staleness risk worth clearing.
    const email = q('input[name="FromEMail"]');
    if (email && item.email) setInputValue(email, item.email);
    if (email && !item.email) FT('warn', 'no_reply_email', 'The item carried no contact email, so Craigslist\'s remembered default (if any) was left in place');

    FT('step', 'Entering the description', 'The description tells buyers condition, size and pickup details.', { descLen: String(item.description || '').length });
    const body = q('#PostingBody') || q('textarea[name="PostingBody"]');
    if (!body) throw hardError('Details', 'Couldn\'t find the posting Description field.');
    // 2026-10-19: Craigslist rejects a posting with an empty description ("All postings require a description"),
    // which looped the edit step. An item with no saved description gets a plain factual line built only from fields
    // it already has (title + condition) -- nothing invented. Logged so the gap is visible.
    let bodyText = String(item.description || '').trim();
    if (!bodyText) {
      bodyText = String(item.title || '').trim() + (item.condition ? '. Condition: ' + item.condition + '.' : '.');
      FT('warn', 'description_empty_fallback', 'This item has no description in FindA.Sale, so its title and condition were used as the Craigslist description. Add a real description to improve the listing.');
    }
    setInputValue(body, bodyText);
    try { if (self.FAS_QTY) self.FAS_QTY.fillQuantity(item); } catch (e) { /* kits: best-effort Quantity field, never blocks */ }

    // BUG FIX (2026-08-31, live-reproduced -- Patrick stuck on "Please supply a value for the
    // 'condition' field" posting furniture): this field was never filled at all. Only EXISTS
    // for categories that require it (furniture confirmed live; others too) -- categories that
    // don't need it simply have no select[name="condition"] on the page, so the existence check
    // below correctly no-ops for those, not an error. Selector/values live-verified by direct
    // DOM inspection against a real post.craigslist.org furniture posting form: id is a
    // dynamically-generated jQuery UI selectmenu id ("ui-id-1"-style, NOT stable) -- must select
    // by name, not id. Real <option> values: 10=new, 20=like new, 30=excellent, 40=good,
    // 50=fair, 60=salvage. item.condition arrives pre-formatted by the SAME
    // toFacebookCondition() the Facebook channel uses (extensionController.ts:14-21, shared
    // across every platform's queue payload, not Craigslist-specific) -- always exactly one of
    // 'New' / 'Used - Like New' / 'Used - Good' / 'Used - Fair' (that function's own default
    // case covers null/unknown as 'Used - Good', so this should always match in practice; the
    // hardError below is defensive, not expected to fire). Facebook's 4-tier scale doesn't map
    // 1:1 onto Craigslist's 6-tier scale -- "Used - Good" intentionally maps to Craigslist's
    // "good" (not "excellent"), the more conservative/literal match.
    const CL_CONDITION_MAP = {
      'new': '10',
      'used - like new': '20',
      'used - good': '40',
      'used - fair': '50',
    };
    const conditionSelect = q('select[name="condition"]');
    if (conditionSelect) {
      const mapped = (window.__FAS_COND__ && window.__FAS_COND__.platformValue('craigslist', item)) || (item.condition ? CL_CONDITION_MAP[String(item.condition).toLowerCase().trim()] : null);
      FT('step', 'Choosing the condition', 'This Craigslist category requires a condition before it will let the post continue.', { itemCondition: item.condition || '' });
      if (mapped) {
        setInputValue(conditionSelect, mapped);
        FT('info', 'condition_set', 'Condition set to Craigslist option ' + mapped, { itemCondition: item.condition || '' });
      } else {
        FT('warn', 'condition_unmatched', 'Could not match the item\'s condition "' + (item.condition || 'not set') + '" to a Craigslist option');
        throw hardError('Details', 'This item needs a condition to post to this Craigslist category, but its condition ("' + (item.condition || 'not set') + '") could not be matched. Set the item\'s condition in FindA.Sale, then try again.');
      }
    }

    const mediaSelect = q('select[name="media_type"]');
    if (mediaSelect) {
      const optVals = Array.from(mediaSelect.options).map((o) => o.value);
      let mediaVal = clMediaTypeFor(item);
      if (optVals.indexOf(mediaVal) === -1) mediaVal = optVals.indexOf('9') !== -1 ? '9' : null;
      if (!mediaVal) {
        throw hardError('Details', 'This Craigslist category needs a media type but none could be matched. Set it on the Craigslist form, then continue.');
      }
      FT('info', 'media_type_set', 'This category needs a media type; chose Craigslist option ' + mediaVal);
      setInputValue(mediaSelect, mediaVal);
      try { console.log('[FAS Craigslist] media_type -> ' + mediaVal); } catch (e) { /* diagnostic only */ }
    }

    await humanPause(700, 1200);
    FT('ok', 'Posting details filled in');
    FT('step', 'Continuing to the photos screen', 'Craigslist saves the details, then asks for photos.');
    clickContinueOrThrow('Details');
  }

  function showReviewOverlay(item, index, total, photosOk, reason) {
    const more = (index + 1) < total;
    try {
      if (reason === 'auto_off') {
        FT('step', 'Waiting for you to review and publish', '"Publish automatically" is switched off, so you check the draft and press Craigslist\'s publish button yourself.');
      } else if (reason === 'no_publish_button') {
        FT('problem', { code: 'cl_no_publish_button', title: 'Craigslist did not show a publish button', what: 'The draft preview is open but there is no "publish" button for FindA.Sale to press.', why: 'Craigslist is most likely asking for phone or email verification first, which only you can complete.', next: 'Finish any verification on this page and press publish yourself, then press "I posted" in the FindA.Sale box so it is recorded. Nothing was published yet.' });
      } else if (reason === 'no_done_button') {
        FT('problem', { code: 'cl_no_done_with_images', title: 'Craigslist\'s "done with images" button was not found', what: 'FindA.Sale added the photos but could not find the button that moves to the review screen.', why: 'Craigslist may have changed this screen, or the photo step needs your attention.', next: 'Check the photos on this page, continue to the review screen yourself, publish, then press "I posted" in the FindA.Sale box.' });
      } else if (reason === 'guard') {
        FT('step', 'Waiting for you to review and publish', 'The publish step already ran twice without Craigslist moving on, so it is handed to you.');
      }
    } catch (e) { /* diagnostics only */ }
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Filled <b>' + escapeHtml(item.title) + '</b> and added its photos.</div>' +
      '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Review the posting, complete any phone/email verification, then click Craigslist\'s <b>publish</b> yourself.</div>' +
      (!photosOk ? '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Photos may not have attached -- add them on this screen.</div>' : '') +
      // (2026-08-08 fix) Always render the "I posted" confirm button, not just when more items
      // remain in the queue -- previously the LAST item in a queue had no confirm button at all
      // (only "Close"), so a manually-published final item was never recorded as listed either.
      button('fas-cl-next', more ? 'I posted - next item &#9654;' : 'I posted - done', true) +
      button('fas-cl-close', 'Close', false) +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
    const next = document.getElementById('fas-cl-next');
    if (next) next.onclick = async () => {
      // (2026-08-08 fix) This overlay is shown whenever the automated flow hands off to the
      // human -- "Publish automatically" unchecked, no publish button found (most likely a
      // phone/email/CAPTCHA verification step), or the images-step advance button was missing.
      // The "I posted" label IS the organizer's own confirmation that they completed the
      // posting -- previously this button only advanced the local queue and never told the
      // backend, so the item had NO server-side listed record and kept showing as postable
      // (unfiltered by "Hide items already listed") forever. Same markListed call
      // doPreviewStep's automated-success path already makes; remoteListingId stays null here
      // too (Craigslist's posting flow never exposes a listing id/url to read back, same as the
      // automated path).
      FT('info', 'user_confirmed_posted', 'You pressed "I posted" for this item');
      await markListedTraced(item, 0, 'manual_confirm');
      try { await recordCraigslistPost(item); } catch (e) {} // S-EXT-CRAIGSLIST-48H-REPOST-GUARD
      clearAttempts();
      let advResp = null;
      try { advResp = await chrome.runtime.sendMessage({ type: 'advanceCraigslistQueue', itemId: item.id }); } catch (e) { FT('warn', 'advance_queue_threw', 'Could not advance the Craigslist queue: ' + ((e && e.message) || 'unknown')); }
      FT('info', 'advance_queue_result', 'Moved the Craigslist queue forward', ftRespCtx(advResp));
      if (more) { FT('end', 'Recorded "' + String(item.title || '').slice(0, 40) + '" as posted. Opening the next item.'); location.href = POST_URL; } else { FT('end', 'Recorded the last queued item as posted.'); bar && bar.remove(); }
    };
    const close = document.getElementById('fas-cl-close');
    if (close) close.onclick = () => bar && bar.remove();
  }


  async function doImagesStep(item, index, total) {
    clearAttempts(); // reached the end of the automatable flow -- reset guards for the next item
    // BUG FIX (2026-08-29, round 12, S-EXT-CRAIGSLIST-DUP): ROOT CAUSE FOUND BY READING THE CODE --
    // 'fasCLPostedHandled' (set by markCraigslistPostedHandled(), checked by
    // craigslistPostedAlreadyHandled(), both below) was NEVER cleared anywhere in this file.
    // sessionStorage survives same-origin navigation within the posting flow, so once item 1's real
    // /k/ confirmation page set this flag, doPostedStep() silently returned immediately -- before
    // markListed, advanceCraigslistQueue, or the "Post another" click -- for every SUBSEQUENT item's
    // own real confirmation page for the rest of the tab session. That leaves item 2+ never reported
    // to the backend as listed and the queue index never advanced past them, so any retry/resume
    // re-processes and re-publishes an item Craigslist already has a live posting for -- exactly the
    // duplicate "Speaker Cable" / "Mugig Guitar Instrument Cable" postings confirmed live in
    // Patrick's craigslist.org/account screenshot. Cleared HERE rather than inside clearAttempts()
    // itself: clearAttempts() is also called from inside doPostedStep() right after
    // markCraigslistPostedHandled() sets this exact flag for THIS item's own confirmation page --
    // folding the removal into that shared helper would have made doPostedStep() immediately erase
    // its own just-set guard, defeating its bfcache double-handling protection. doImagesStep() runs
    // once per item, before that item ever reaches its own posted-confirmation page, so clearing it
    // here guarantees a clean flag for every item's own eventual 'posted' check without touching
    // doPostedStep()'s own use of it.
    sessionStorage.removeItem('fasCLPostedHandled');
    overlay('<b>FindA.Sale</b> - adding photos...');
    FT('step', 'Adding the photos', 'Listings with photos sell better; FindA.Sale fetches each photo and attaches it to Craigslist\'s upload box.', { photos: (item.photoUrls || []).length });
    const photosOk = await injectPhotos(item.photoUrls);
    if ((item.photoUrls || []).length && !photosOk) FT('warn', 'photos_not_attached', 'The photos could not be attached automatically (fetch failed or no upload box)', { photos: item.photoUrls.length });
    else if (!(item.photoUrls || []).length) FT('info', 'no_photos', 'This item has no photos to attach');
    else FT('ok', 'Photos handed to Craigslist\'s uploader');
    sessionStorage.setItem('fasCLPhotosOk', photosOk ? '1' : '0');
    await humanPause(700, 1200);
    let doneBtn = document.getElementById('doneWithImages');
    if (!doneBtn) {
      // Couldn't find Craigslist's own advance button -- fall back to showing the review overlay
      // right here instead of stranding the human with no guidance.
      showReviewOverlay(item, index, total, photosOk, 'no_done_button');
      return;
    }
    // BUG FIX 2026-09-08 (S-EXT-CRAIGSLIST-IMAGES-LAG, P0): don't click "done with images" based
    // on thumbnail count / a fixed pause alone -- poll Craigslist's own upload-progress signal
    // first (see waitForImagesUploadComplete() above for the live-confirmed root cause). 20s bound
    // gives comfortable headroom for higher photo-count listings (Patrick-observed lag scales with
    // photo count; eBay listings with 20+ photos need more time per his own comparison). If the
    // poll times out without confirming, do NOT click blindly -- surface the same kind of honest
    // "still processing" diagnostic this file already uses elsewhere rather than fabricate
    // progress.
    overlay('<b>FindA.Sale</b> - waiting for photos to finish uploading...');
    FT('step', 'Waiting for the photos to finish uploading', 'Pressing "done with images" too early makes Craigslist silently ignore the click, so the extension waits until every upload bar is full.');
    // BUG FIX 2026-09-16 (S-EXT-CRAIGSLIST-IMAGES-LAG-10PLUS, P0, same dispatch as the
    // waitForImagesUploadComplete fix above): the flat 20000ms bound didn't scale with photo
    // count, but this file's own prior comment already noted the completion lag grows with photo
    // count. Baseline 20s covers up to 5 photos unchanged (no behavior change for the common
    // case); each photo beyond that adds 2.5s, capped at 45s total, so a 10-photo listing gets
    // ~32.5s instead of 20s. These numbers are a reasoned estimate, not a live-measured curve --
    // if 10+ photo listings still time out at this bound, that's the next thing to widen.
    const imagesPhotoCount = (item && item.photoUrls && item.photoUrls.length) || 0;
    const imagesUploadTimeoutMs = Math.min(45000, 20000 + Math.max(0, imagesPhotoCount - 5) * 2500);
    const uploadDone = await waitForImagesUploadComplete(imagesUploadTimeoutMs);
    if (uploadDone) FT('ok', 'Photo uploads finished', { photos: imagesPhotoCount });
    else FT('warn', 'upload_wait_timeout', 'Photo uploads still not finished after ' + Math.round(imagesUploadTimeoutMs / 1000) + 's', { photos: imagesPhotoCount, timeoutMs: imagesUploadTimeoutMs });
    if (!uploadDone) {
      overlayError('Images', 'Photos are still uploading after waiting -- Craigslist\'s own upload progress hasn\'t finished. Please wait for the upload to complete, then click "done with images" yourself.');
      return;
    }
    doneBtn = document.getElementById('doneWithImages') || doneBtn;
    // BUG FIX 2026-08-19 (S-EXT-BATCH, P1): this used to click doneBtn and return immediately with
    // NO verification the click actually did anything -- unlike doPreviewStep's own
    // waitForCraigslistPublish, which DOES poll. Reported symptom: stuck on the photo-upload page,
    // "moving to review screen" toast never resolves -- most likely the async photo upload hadn't
    // finished settling when the button was clicked, so the click no-op'd (Craigslist's own JS
    // silently ignored it) and nothing here ever noticed. Now polls for a real step change via
    // waitForStepChange, and retries the click once (Craigslist may just need a moment longer)
    // before giving up and handing off to the human with a clear, specific message instead of a
    // toast that just hangs forever.
    overlay('<b>FindA.Sale</b> - moving to the review screen...');
    FT('step', 'Moving to the review screen', 'Pressing "done with images" so Craigslist shows the draft preview before publishing.');
    doneBtn.click(); // -> ?s=preview (unpublished draft, NOT live) if it actually took.
    let advanced = await waitForStepChange('images', 6000);
    if (!advanced) {
      doneBtn = document.getElementById('doneWithImages');
      if (doneBtn) {
        await humanPause(800, 1400);
        doneBtn.click();
        advanced = await waitForStepChange('images', 6000);
      }
    }
    if (advanced) FT('ok', 'Craigslist moved to the review screen');
    if (!advanced) {
      overlayError('Images', 'Clicked "Done with images" but Craigslist didn\'t move to the review screen -- the photo upload may still be processing. Please check this screen and continue yourself.');
      return;
    }
    // If we get here, a real page navigation happened -- this script instance's job is done; the
    // fresh instance injected on the new page (?s=preview) picks up from run()/detectStep() on its
    // own. No further action needed.
  }

  async function doPreviewStep(item, index, total, autoPublish) {
    const photosOk = sessionStorage.getItem('fasCLPhotosOk') !== '0';
    sessionStorage.removeItem('fasCLPhotosOk');
    if (!autoPublish) { showReviewOverlay(item, index, total, photosOk, 'auto_off'); return; }
    if (guardStop('preview')) { showReviewOverlay(item, index, total, photosOk, 'guard'); return; }
    FT('step', 'Looking for the publish button on the draft', 'The draft is not live until it is published; FindA.Sale presses publish for you because "Publish automatically" is on.');

    const publishBtn = Array.from(document.querySelectorAll('button')).find((b) => norm(b.textContent) === 'publish');
    if (!publishBtn) {
      // No publish button here -- most likely Craigslist inserted a phone/email verification
      // step this script doesn't recognize. Never guess past that; hand off to the human.
      showReviewOverlay(item, index, total, photosOk, 'no_publish_button');
      return;
    }

    FT('step', 'Publishing the listing', 'Pressing Craigslist\'s publish button, then watching for the page to leave the draft preview to confirm it went live.');
    overlay('<b>FindA.Sale</b> - publishing <b>' + escapeHtml(item.title) + '</b>...');
    await humanPause(500, 900);
    publishBtn.click();

    const published = await waitForCraigslistPublish(6000);
    if (published) FT('ok', 'Craigslist accepted the publish'); 
    if (!published) {
      overlayError('Publish', 'Clicked publish but couldn\'t confirm it went through -- Craigslist may be asking for phone/email verification. Check this listing yourself before assuming it posted.');
      return;
    }

    // ADR-100 (2026-08-06/07): report the confirmed publish server-side so Craigslist listings
    // are tracked at all (previously zero server-side record existed for this channel, see
    // ADR-100 §2.2) and so a renewal-due date gets computed. Reuses the EXISTING 'markListed'
    // message type already handled in background.js -- not a new message. Best-effort: a
    // failure here must never undo or block the publish that already happened.
    await markListedTraced(item, 0, 'auto_publish');
    try { await recordCraigslistPost(item); } catch (e) {} // S-EXT-CRAIGSLIST-48H-REPOST-GUARD

    clearAttempts();
    const more = (index + 1) < total;
    // BUG FIX 2026-08-28 (S-EXT-AUTOPUBLISH-STALL-FLEET, same root cause as fas-poshmark.js's,
    // fas-mercari.js's, and fas-grailed.js's identical fixes shipped same session): this tail only
    // runs when autoPublish is true (see the `if (!autoPublish)` guard earlier in doPreviewStep),
    // so a mid-run item must never wait on a manual click to continue.
    if (more) {
      // 2026-09-17: this in-page continuation runs rarely if ever in real production (Craigslist's
      // actual publish causes a hard cross-origin navigation to a regional-subdomain confirmation
      // page that destroys this script's context before it gets here -- see background.js's
      // tabs.onUpdated "reliability net", which is what actually drives real runs). Kept in sync
      // with it anyway: must NOT blindly navigate to POST_URL without checking whether background.js
      // just started a long session-cooldown pause (CRAIGSLIST_SESSION_CAP reached, or a rate-limit
      // hit) -- doing so would fight the intentional pause instead of respecting it.
      let advanceResp = null;
      try { advanceResp = await chrome.runtime.sendMessage({ type: 'advanceCraigslistQueue', itemId: item.id }); } catch (e) { FT('warn', 'advance_queue_threw', 'Could not advance the Craigslist queue: ' + ((e && e.message) || 'unknown')); }
      FT('info', 'advance_queue_result', 'Moved the Craigslist queue forward' + (advanceResp && advanceResp.sessionPaused ? ' (pausing for the posting limit)' : ''), Object.assign({ sessionPaused: !!(advanceResp && advanceResp.sessionPaused) }, ftRespCtx(advanceResp)));
      if (advanceResp && advanceResp.sessionPaused) {
        FT('end', 'Published "' + String(item.title || '').slice(0, 40) + '". Pausing for Craigslist\'s posting limit, will resume automatically.');
        overlayInfo('Published <b>' + escapeHtml(item.title) + '</b>. Pausing for Craigslist\'s posting limit -- will resume automatically.');
        return;
      }
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Published <b>' + escapeHtml(item.title) + '</b>.</div>' +
        '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Auto-publish is on -- moving to the next item...</div>' +
        '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
      await humanPause(600, 1200);
      FT('end', 'Published "' + String(item.title || '').slice(0, 40) + '". Opening the next item.');
      location.href = POST_URL;
      return;
    }
    FT('end', 'Published "' + String(item.title || '').slice(0, 40) + '". Queue complete.');
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Published <b>' + escapeHtml(item.title) + '</b>.</div>' +
      button('fas-cl-close', 'Close', false) +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
    const close = document.getElementById('fas-cl-close');
    if (close) close.onclick = () => bar && bar.remove();
  }

  // Handles Craigslist's REAL post-publish confirmation page (post.craigslist.org/k/...).
  // doPreviewStep's own markListed/advanceCraigslistQueue/POST_URL continuation never gets a
  // chance to run here -- Craigslist's publish click causes a genuine full-page navigation to
  // THIS page, which destroys the old page's JS execution context mid-poll (same failure class
  // documented at waitForStepChange above). A fresh script instance loads on this page instead,
  // and this is where that dropped continuation actually gets picked back up. Mirrors
  // doPreviewStep's own success-path shape exactly: markListed always fires (this item genuinely
  // posted); advanceCraigslistQueue + onward navigation only fire when there's a next item to
  // process (a queue-complete last item just sits here, same as doPreviewStep's own !more branch).
  function craigslistPostedAlreadyHandled() { return sessionStorage.getItem('fasCLPostedHandled') === '1'; }
  function markCraigslistPostedHandled() { sessionStorage.setItem('fasCLPostedHandled', '1'); }

  async function doPostedStep(item, index, total) {
    // Guard against double-handling (e.g. a bfcache restore of this exact page) -- markListed and
    // advanceCraigslistQueue must each fire at most once per real publish.
    if (craigslistPostedAlreadyHandled()) return;
    markCraigslistPostedHandled();
    clearAttempts();

    FT('step', 'Craigslist confirmed the post is live', 'This is Craigslist\'s own confirmation page, so the item is recorded as listed and the queue moves on.', { index: index, total: total });
    await markListedTraced(item, 2000, 'confirmation_page');
    try { await recordCraigslistPost(item); } catch (e) {} // S-EXT-CRAIGSLIST-48H-REPOST-GUARD

    const more = (index + 1) < total;
    if (!more) {
      FT('end', 'Posted "' + String(item.title || '').slice(0, 40) + '". Queue complete.');
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Item posted -- queue complete.</div>' +
        '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Published <b>' + escapeHtml(item.title) + '</b>.</div>' +
        button('fas-cl-posted-close', 'Close', false) +
        '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
      const closeBtn = document.getElementById('fas-cl-posted-close');
      if (closeBtn) closeBtn.onclick = () => bar && bar.remove();
      return;
    }

    let postedAdv = null;
    try { postedAdv = await chrome.runtime.sendMessage({ type: 'advanceCraigslistQueue', itemId: item.id }); } catch (e) { FT('warn', 'advance_queue_threw', 'Could not advance the Craigslist queue: ' + ((e && e.message) || 'unknown')); }
    FT('info', 'advance_queue_result', 'Moved the Craigslist queue forward', ftRespCtx(postedAdv));
    FT('step', 'Moving on to the next item', 'Clicking Craigslist\'s own "Post another" so its flow decides the next screen.', { next: index + 2, total: total });
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Item posted -- advancing to the next item.</div>' +
      '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Published <b>' + escapeHtml(item.title) + '</b>. Auto-publish is on -- moving to the next item...</div>' +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Item ' + (index + 1) + ' of ' + total + '</div>');
    await humanPause(600, 1200);

    // Prefer Craigslist's own real "Post another" control (confirmed present on this exact
    // confirmation screen) over a hardcoded URL -- lets Craigslist's own flow drive whatever the
    // correct next step actually is, same "click real controls, don't hard-navigate to guessed
    // URLs" lesson already learned on Poshmark. Only fall back to POST_URL if it can't be found.
    const postAnother = Array.from(document.querySelectorAll('a, button')).find((el) => /post another/i.test(el.textContent || ''));
    if (postAnother) {
      console.log('[FAS Craigslist] clicking "Post another" to resume the queue for item', index + 2, 'of', total);
      FT('end', 'Posted "' + String(item.title || '').slice(0, 40) + '". Starting the next item.');
      postAnother.click();
    } else {
      FT('warn', 'post_another_missing', '"Post another" was not on the confirmation page; opening the Craigslist posting start page instead');
      console.log('[FAS Craigslist] "Post another" control not found on the confirmation page -- falling back to POST_URL navigation.');
      location.href = POST_URL;
    }
  }

  // Handles Craigslist's own "copy from previous posting" convenience prompt (see
  // isCraigslistCopyFromPreviousPrompt() above). The safe, simple fix is to click Craigslist's own
  // "skip" button -- found by text match, same defensive approach doPostedStep() already uses to
  // find "Post another" (never a hardcoded selector/id that hasn't been verified live). Clicking
  // "skip" forces a genuinely fresh, empty posting form for the new item, so this file's own
  // existing category/condition/field-filling logic (doTypeStep/doCatStep/doEditStep etc.) runs
  // cleanly from scratch with zero risk of inheriting a stale category -- or stale region/
  // location/address -- from an unrelated prior post. Deliberately does NOT attempt to selectively
  // uncheck just the category checkbox and click "re-use selected data" instead -- skip is
  // simpler, safer, and sidesteps region/location/address reuse risk too (e.g. an organizer
  // running sales from more than one address).
  async function doCopyFromPreviousStep() {
    FT('step', 'Skipping Craigslist\'s "copy from previous posting" screen', 'Reusing the previous post\'s data could silently carry over the wrong category, area or address, so a clean form is requested.');
    overlay('<b>FindA.Sale</b> - skipping Craigslist\'s "copy from previous posting" prompt for a clean form...');
    console.log('[FAS Craigslist] copy-from-previous-posting prompt detected, clicking skip for a clean form');
    const findSkipBtn = () => Array.from(document.querySelectorAll('a, button, input[type="submit"], input[type="button"]'))
      .find((el) => norm(el.textContent || el.value) === 'skip');
    let skipBtn = findSkipBtn();
    if (!skipBtn) {
      throw hardError('CopyFromPrevious', 'Couldn\'t find Craigslist\'s "skip" control on the copy-from-previous-posting prompt.');
    }
    await humanPause(400, 800);
    skipBtn.click();
    // BUG FIX (2026-08-29, round 12, S-EXT-CRAIGSLIST-DUP): this used to click skip and return
    // immediately with NO verification the click actually produced a fresh, empty form -- unlike
    // doImagesStep's "Done with images" click, which DOES poll via waitForStepChange. Fire-and-forget
    // here meant a no-op click (Craigslist's own JS not yet settled) would go completely unnoticed,
    // and the next item's flow could carry on filling out whatever form was still showing. Now polls
    // for a real step change the same way doImagesStep does, retries the click once, and hands off to
    // the human with a clear error instead of silently assuming success.
    let advanced = await waitForStepChange('copyFromPrevious', 6000);
    if (!advanced) {
      skipBtn = findSkipBtn();
      if (skipBtn) {
        await humanPause(400, 800);
        skipBtn.click();
        advanced = await waitForStepChange('copyFromPrevious', 6000);
      }
    }
    if (advanced) FT('ok', 'Craigslist gave a fresh posting form');
    if (!advanced) {
      throw hardError('CopyFromPrevious', 'Clicked "skip" but Craigslist didn\'t move to a fresh posting form -- please check this screen and continue yourself so a stale category or details don\'t carry over.');
    }
  }

  // Handles the choose-area confirmation screen (see isCraigslistChooseAreaStep() above). The
  // account's correct region is already the pre-filled/displayed value in the <select> -- do NOT
  // attempt to change it (that risks overwriting a correct default with a guess); simply confirm
  // by clicking Craigslist's own "continue" button via the shared continueButton()/
  // clickContinueOrThrow() helpers, same defensive text-match approach doTypeStep()/doCatStep()
  // already use (never a hardcoded selector/id that hasn't been verified live).
  async function doChooseAreaStep() {
    FT('step', 'Confirming the pre-filled posting region', 'Craigslist re-asks which area to post to; your account\'s own region is already selected, so it is confirmed unchanged.');
    overlay('<b>FindA.Sale</b> - confirming the pre-filled posting region...');
    console.log('[FAS Craigslist] choose-area step detected, clicking continue to confirm the pre-filled region');
    await humanPause(400, 800);
    clickContinueOrThrow('ChooseArea');
  }

  // Handles Craigslist's phone-verification wall (see isCraigslistPhoneVerificationStep() above).
  // Deliberately does NOT attempt to bypass or fill in anything -- a human must receive the real
  // code on a real phone and enter it. This only makes the stall visible and explains what's
  // happening; the MutationObserver re-run wired up in setupReRunObserver() below picks the flow
  // back up automatically once the human finishes and the real confirmation content appears,
  // without requiring a page reload.
  async function doPhoneVerificationStep() {
    FT('step', 'Waiting for you to enter Craigslist\'s phone verification code', 'Only you can receive the code on your phone, so FindA.Sale pauses; it continues by itself once Craigslist moves on.');
    if (!window.__fasClPhoneProblemShown) {
      window.__fasClPhoneProblemShown = true;
      FT('problem', { code: 'cl_phone_verification', title: 'Craigslist wants to verify your phone', what: 'Craigslist is asking for a phone verification code before it will finish this post.', why: 'Craigslist requires this for some accounts and posts. A code is texted or called to your phone, and FindA.Sale never enters it for you.', next: 'Close this, enter the code on the Craigslist page, and FindA.Sale will continue automatically once the post goes through. Nothing has been published yet.' });
    }
    overlayInfo('Craigslist needs phone verification for this post -- enter the code you receive, then FindA.Sale will continue automatically once it\'s done.');
  }

  // ---- re-run on client-side content changes (round 8 fix, S-EXT-CRAIGSLIST-STALL round 7) ----
  // start() below only ever called run()/detectStep() ONCE per page load (document_idle
  // injection), matching every prior round's assumption that the next real state always arrives
  // via a fresh full-page navigation (which re-injects this script from scratch). CONFIRMED GAP
  // this round: a real item sat at a posting-confirmation URL whose body text unambiguously
  // matched isCraigslistPostedConfirmation() when queried directly, yet doPostedStep() never
  // fired -- most likely because Craigslist's phone-verification wall showed at that SAME URL
  // first, and once the human completed it, the real confirmation content appeared WITHOUT a
  // fresh navigation (a client-side swap), so this script's one-shot start() never got a chance to
  // re-check. runInFlight/lastObservedStep/currentRunArgs below back a MutationObserver that
  // re-detects the step (debounced) whenever the page's content changes substantially, and only
  // actually re-invokes run() when the DETECTED STEP itself changed -- never on every mutation --
  // so this can't thrash the same handler repeatedly. Reuses the existing guardStop()/
  // attemptCount() loop guard (auto-fill steps) and craigslistPostedAlreadyHandled() (posted step)
  // completely unchanged for the actual re-entrancy protection; runInFlight here additionally
  // prevents two overlapping run() calls if a mutation fires while a previous run() is still
  // mid-await.
  let runInFlight = false;
  let lastObservedStep = null;
  let currentRunArgs = null;

  async function runGuarded(item, index, total, autoPublish) {
    if (runInFlight) return;
    runInFlight = true;
    try {
      await run(item, index, total, autoPublish);
    } catch (e) {
      overlayError((e && e.fasStep) || 'this', (e && e.message) || '');
    } finally {
      runInFlight = false;
    }
  }

  function setupReRunObserver() {
    if (!currentRunArgs || !document.body) return; // nothing queued for this tab -- nothing to watch for
    let debounceTimer = null;
    const observer = new MutationObserver(() => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (runInFlight || !currentRunArgs) return;
        const step = detectStep();
        if (step === lastObservedStep) return; // no real state change -- don't re-fire the same handler
        lastObservedStep = step;
        runGuarded(currentRunArgs.item, currentRunArgs.index, currentRunArgs.total, currentRunArgs.autoPublish);
      }, 800);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  // Fires the first time a page load lands on the rate-limit block page (detectStep() ==
  // 'rateLimited', see the fix there for how this URL/body-text is recognized). Reports the same
  // craigslistRateLimitHit message waitForCraigslistPublish already sends (background.js's
  // existing handler appends it to fasCraigslistPostLog unchanged), shows a plain-language stop
  // message that says what actually happened instead of guessing at verification, and does NOT
  // click "Edit Again" or retry -- this is a hard stop, not a guardStop()-style retry-twice case.
  let rateLimitStepReported = false;
  async function doRateLimitedStep() {
    console.log('[FAS Craigslist] rate-limit page detected (s=postcount or matching text)');
    if (!rateLimitStepReported) {
      rateLimitStepReported = true;
      // DIAGNOSTIC 2026-09-17 round 2 (Patrick: log came back undefined after the first fix) --
      // was a blind fire-and-forget .catch(() => {}); now logs the real outcome so a send failure
      // (e.g. extension context invalidated) is visible here instead of silently vanishing.
      try {
        chrome.runtime.sendMessage({ type: 'craigslistRateLimitHit', bodyTextSnippet: bodyText().slice(0, 300) })
          .then((r) => console.log('[FAS Craigslist] rate-limit report sent, background acked:', r))
          .catch((e) => console.error('[FAS Craigslist] rate-limit report REJECTED:', e && e.message));
      } catch (e) {
        console.error('[FAS Craigslist] rate-limit report THREW synchronously:', e && e.message);
      }
    }
    FT('problem', { code: 'cl_rate_limited', title: 'Craigslist\'s posting limit was hit', what: 'Craigslist says you are posting too rapidly and has blocked new posts for now.', why: 'Craigslist limits how many posts an account can make in a short time. Nothing is wrong with this listing.', next: 'FindA.Sale stopped here. The remaining items are still queued; resume this batch in a few hours when the limit resets.' });
    overlayInfo('<b style="color:#ffcf7a">Craigslist\'s posting limit was hit</b><br>Stopping here -- nothing wrong with this listing. ' +
      'The remaining items are still queued; try resuming this batch in a few hours once Craigslist\'s limit resets.');
  }

  function postingIdentityMismatch(item, step) {
    try {
      const G = (typeof window !== 'undefined' && window.FAS_CL_GUARD) || null;
      if (!G || !item) return false;
      const pageTitle = G.pagePostingTitle(document);
      if (!pageTitle || G.titlesCompatible(pageTitle, item.title) !== 'mismatch') return false;
      FT('problem', {
        code: 'cl_posting_identity_mismatch',
        title: 'Craigslist is showing a different posting',
        what: 'This Craigslist page is for "' + String(pageTitle).slice(0, 60) + '", not for "' + String(item.title || '').slice(0, 60) + '".',
        why: 'Craigslist keeps one posting in progress per session, and another Craigslist task left its page open here. Continuing would publish or record the wrong item.',
        next: 'FindA.Sale stopped here. Nothing was published or marked as listed for this item. Finish or close the other Craigslist tab, then start this item again.',
        ctx: { step: step, pageTitle: String(pageTitle).slice(0, 80), expected: String(item.title || '').slice(0, 80) }
      });
      overlayInfo('<b style="color:#ffcf7a">Stopped: this Craigslist page is for a different posting</b><br>Nothing was published or marked as listed. Close the other Craigslist tab and start this item again.');
      currentRunArgs = null;   // stop the re-run observer from acting on this page
      return true;
    } catch (e) { return false; }
  }

  async function run(item, index, total, autoPublish) {
    const step = detectStep();
    lastObservedStep = step; // keeps the MutationObserver re-run comparison above in sync with
                              // whatever step actually got acted on, whether this run() call came
                              // from start() or from a later mutation-triggered re-check.
    if (step === 'rateLimited') { await doRateLimitedStep(); return; }
    // 2026-10-17 identity check: Craigslist keeps one posting-flow state per browser session, so another Craigslist task (a price edit, a
    // second tab) can leave THIS tab on a different item's preview / images / confirmation page. Publishing, or recording "listed", from
    // there would act on someone else's posting. Only a positive title mismatch stops; an unreadable title never does.
    if ((step === 'preview' || step === 'images' || step === 'posted') && postingIdentityMismatch(item, step)) return;
    if (step === 'edit') { if (!guardStop('edit')) await doEditStep(item); return; }
    if (step === 'images') { await doImagesStep(item, index, total); return; }
    if (step === 'preview') { await doPreviewStep(item, index, total, autoPublish); return; }
    if (step === 'posted') { await doPostedStep(item, index, total); return; }
    if (step === 'copyFromPrevious') { await doCopyFromPreviousStep(); return; }
    if (step === 'phoneVerification') { await doPhoneVerificationStep(); return; }
    if (step === 'chooseArea') { if (!guardStop('chooseArea')) await doChooseAreaStep(); return; }
    if (step === 'type') { if (!guardStop('type')) await doTypeStep(); return; }
    if (step === 'cat') { if (!guardStop('cat')) await doCatStep(item); return; }
    if (step === 'geoverify') { if (!guardStop('geoverify')) await doGeoverifyStep(item); return; }
    // subarea / area / unrecognized location chooser: we can't pick a location confidently (the
    // item carries no Craigslist area), so guide the human rather than guess.
    FT('step', 'Waiting at a Craigslist screen FindA.Sale does not fill', 'FindA.Sale has no safe way to pick the location/area here, so you continue through it and it takes over at the posting details.', { detectedStep: step });
    FT('info', 'unrecognized_step', 'No handler for this Craigslist screen', { snapshot: FT('snapshot') });
    overlayInfo('Ready to autofill. Continue through this Craigslist screen -- FindA.Sale takes over at the posting details.');
  }

  // Craigslist removal logic (find/delete a posting on sold-elsewhere) MOVED 2026-09-17 to
  // extension/fas-craigslist-removal-frame.js -- root cause: the postings table on
  // www.craigslist.org/account renders inside a cross-origin iframe
  // (accounts.craigslist.org/login/home) this file's content-script scope never covered, so
  // the removal DOM code here could never see a single posting. See
  // claude_docs/feature-notes/adr-craigslist-vinted-removal-rootcause-2026-09-17.md.

  async function start() {
    await sleep(500); // let the page settle before reading the DOM
    // (2026-08-08) Independent of whatever's queued -- runs on every post.craigslist.org load,
    // same "always run" pattern as fas-remove.js's sold-detection scan.
    reportLoginState();
    let queued;
    try { queued = await chrome.runtime.sendMessage({ type: 'getCraigslistQueueItem' }); } catch (e) { FT('info', 'queue_fetch_failed', 'Could not ask the extension for the Craigslist queue: ' + ((e && e.message) || 'unknown')); return; }
    if (!queued || !queued.ok || !queued.item) return; // nothing queued -- stay silent (page also loads for normal use)
    FT('begin', { platform: 'CRAIGSLIST', flow: 'post', item: { id: queued.item.id, title: queued.item.title }, itemPos: (queued.index + 1) + ' of ' + queued.total });
    FT('info', 'queue_item', 'Got the next Craigslist item from the queue', { index: queued.index, total: queued.total, autoPublish: queued.autoPublish !== false, photos: (queued.item.photoUrls || []).length, category: queued.item.category || '' });
    FT('step', 'Checking Craigslist\'s prohibited-items rules and 48-hour repost rule', 'Craigslist bans some item types and only allows reposting the same item once every 48 hours, so FindA.Sale checks before touching the form.');

    // Craigslist Prohibited Items gate (S-CROSS-MARKETPLACE-AUDIT-2026-09-03) -- checked BEFORE any
    // DOM interaction, same placement as fas-content.js's identical Facebook check. Defense-in-depth:
    // popup.js's PLATFORM_ELIGIBILITY_KEY/isIneligibleOnCurrentChannel already hides/disables these
    // items by default, but "Show all items" can override that, and this is the earliest point in
    // this file that can still stop a genuinely-prohibited item before it's ever filled+published.
    // Skips straight to the next queued item -- markListed is NEVER called, so it stays available to
    // push on other channels.
    const clReason = craigslistRestrictionReason(queued.item.category, queued.item.title);
    if (clReason) {
      console.warn('[FAS Craigslist] skipping listing (Prohibited Items policy):', queued.item.id, queued.item.title, clReason);
      FT('problem', { code: 'cl_prohibited_item_skipped', title: 'Skipped: Craigslist does not allow this item', what: 'This item matches one of Craigslist\'s prohibited categories, so FindA.Sale skipped it.', why: clReason, next: 'It was not posted and was not marked as listed, so it stays available for other channels. Moving on to the next queued item, if any.', ctx: { category: queued.item.category || '' } });
      overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Skipped <b>' + escapeHtml(queued.item.title || 'this item') + '</b> -- ' + escapeHtml(clReason) + '</div>');
      await humanPause(1200, 1800);
      try { await chrome.runtime.sendMessage({ type: 'advanceCraigslistQueue', itemId: queued.item.id }); } catch (e) {}
      const next = await (async () => { try { return await chrome.runtime.sendMessage({ type: 'getCraigslistQueueItem' }); } catch (e) { return null; } })();
      if (next && next.ok && next.item) { location.href = POST_URL; } else { FT('end', 'Skipped the last queued item (prohibited on Craigslist). Queue finished.'); overlay('<b>FindA.Sale</b> — all done. Happy selling!'); setTimeout(() => bar && bar.remove(), 4000); }
      return;
    }

    // 48-hour same-item/category/area repost guard (S-EXT-CRAIGSLIST-48H-REPOST-GUARD) -- see
    // craigslistRepostBlockReason()'s comment above. Checked right after the Prohibited Items
    // gate, same placement/skip-and-advance UX, before any DOM interaction. markListed is NEVER
    // called here, so the item stays available to push on other channels; recordCraigslistPost()
    // is only ever called from a CONFIRMED publish (the 3 markListed call sites below), never here.
    const clRepostReason = await craigslistRepostBlockReason(queued.item);
    if (clRepostReason) {
      console.warn('[FAS Craigslist] skipping listing (48h repost guard):', queued.item.id, queued.item.title, clRepostReason);
      FT('problem', { code: 'cl_repost_48h_skipped', title: 'Skipped: posted on Craigslist less than 48 hours ago', what: 'FindA.Sale skipped this item because the same item/category/area was already posted on Craigslist within the last 48 hours.', why: clRepostReason, next: 'It was not posted again and the queue moves on. Try again after the 48 hours, or change the category or area if it is genuinely different.' });
      overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Skipped <b>' + escapeHtml(queued.item.title || 'this item') + '</b> -- ' + escapeHtml(clRepostReason) + '</div>');
      await humanPause(1200, 1800);
      try { await chrome.runtime.sendMessage({ type: 'advanceCraigslistQueue', itemId: queued.item.id }); } catch (e) {}
      const repostNext = await (async () => { try { return await chrome.runtime.sendMessage({ type: 'getCraigslistQueueItem' }); } catch (e) { return null; } })();
      if (repostNext && repostNext.ok && repostNext.item) { location.href = POST_URL; } else { FT('end', 'Skipped the last queued item (48-hour repost rule). Queue finished.'); overlay('<b>FindA.Sale</b> — all done. Happy selling!'); setTimeout(() => bar && bar.remove(), 4000); }
      return;
    }

    FT('ok', 'Item passed the pre-checks');
    currentRunArgs = { item: queued.item, index: queued.index, total: queued.total, autoPublish: queued.autoPublish !== false };
    // Watch for client-side content changes (round 8 fix -- see setupReRunObserver() above) BEFORE
    // the first run so a transition that happens mid-run() (e.g. verification wall clearing while
    // the first run() call is still resolving) is never missed.
    setupReRunObserver();
    await runGuarded(currentRunArgs.item, currentRunArgs.index, currentRunArgs.total, currentRunArgs.autoPublish);
  }

  // 2026-09-17: this file's removal-flow branch (www.craigslist.org/account) was removed --
  // the actual removal logic now lives in extension/fas-craigslist-removal-frame.js, scoped to
  // the iframe that page's postings table actually renders in. This file now only ever needs to
  // run its post.craigslist.org posting flow.
  start();
})();
