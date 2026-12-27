/* FindA.Sale — content script on facebook.com/marketplace/create/*.
 * Fills each queued item and auto-advances through every Facebook step, clicking
 * Publish itself unless the organizer unchecked "Publish automatically" in the popup
 * (autoPublish flag, threaded from popup.js -> background.js storage -> here). Stops
 * immediately on any hard error. ADR-084 amendment 2026-07-15. Selectors come from
 * fas-selectors.js. Also sets Facebook's "Hide from friends" privacy toggle by default
 * (fasHideFromFriends, standing preference, S-FB-HIDE-FROM-FRIENDS 2026-09-18).
 */
(function () {
  const SEL = window.__FAS_SEL__;
  if (!SEL) return;
  const LABELS = SEL.LABELS;

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  // Step narration + diagnostics (fas-trace.js). Guarded so a missing/broken trace module never affects the flow.
  function T(fn) {
    try { const t = window.FAS_TRACE; if (t && typeof t[fn] === 'function') return t[fn].apply(t, Array.prototype.slice.call(arguments, 1)); } catch (e) { /* tracing must never break the flow */ }
  }
  function onLoginWall() {
    try {
      return /^\/(login|checkpoint|disabled)(\/|$)/i.test(location.pathname || '') ||
        !!document.querySelector('input[name="pass"][type="password"], form[action*="/login"] input[type="password"]');
    } catch (e) { return false; }
  }

  // Facebook Commerce Policy: coins/currency AND weapons/ammunition/explosives cannot be listed
  // on Facebook Marketplace. Mirrors isFacebookRestrictedItem()/facebookRestrictionReason() in
  // extensionController.ts (kept in sync manually; same "trivial pure map -- not worth a shared
  // import" pattern as toFacebookCondition's mirror comment in that file). Text-only here --
  // queue entries carry item.category and item.title but not ebayCategoryId, so this is the
  // free-text fallback slice of the backend check, not the ID-based primary check. This is
  // DEFENSE-IN-DEPTH ONLY: popup.js already disables selection and background.js already skips
  // queueing these items for Facebook, and the backend's markItemListed call is the real
  // authoritative reject. This guard exists purely in case an item was queued before a fix
  // shipped (a stale cached fasQueue) or some other path slips one through.
  //
  // FIXED S-FB-WEAPON-COIN-FIX-2026-09-03 (live incident): this fallback previously had ZERO
  // weapons keywords at all (only coin/currency), so it did nothing to stop a dagger from being
  // auto-filled and auto-SUBMITTED to Facebook -- this is the one gate in the whole pipeline that
  // runs immediately before Facebook's own form is filled in, so its gap here is what actually let
  // the dagger through and got the account restricted. Also FIXED: this check previously had NO
  // excludeKeywords carve-out at all (unlike the backend's), so it would have wrongly skipped
  // legitimate coin accessories (tubes, slab inserts, holders) too -- it never got the chance to
  // fire wrong in practice only because popup.js's badge (driven by the backend's correct
  // exclude-aware check) already prevented those items from being queued for Facebook in the
  // first place; this fallback was simply stale/wrong the whole time. Keyword lists below are kept
  // literally in sync with marketplaceEligibilityRules.ts's FACEBOOK rules (9 as of
  // S-FB-COMPLIANCE-AUDIT-2026-09-18) -- if any change there, update here too.
  // Extended S-FB-COMPLIANCE-AUDIT-2026-09-18 -- bullion/precious-metal sold by weight faces
  // the same real-money/cash-equivalent enforcement risk as coins/currency (see
  // marketplaceEligibilityRules.ts's coin rule comment for sourcing).
  const FB_COIN_CURRENCY_NAME_KEYWORDS = [
    'coin', 'currency', 'paper money',
    'bullion', 'silver bar', 'gold bar', 'silver round', 'gold round', 'troy ounce',
  ];
  const FB_COIN_CURRENCY_EXCLUDE_KEYWORDS = [
    'tube', 'holder', 'capsule', 'flip', 'album', 'slab', 'sleeve', 'case', 'display',
    'book', 'page', 'mount', 'folder', 'box', 'organizer', 'storage',
  ];
  const FB_WEAPON_NAME_KEYWORDS = [
    'weapon', 'firearm', 'gun', 'ammo', 'ammunition', 'explosive',
    'dagger', 'sword', 'bayonet', 'blade', 'knife',
    'taser', 'stun gun', 'nunchuck', 'nunchaku', 'baton', 'brass knuckle',
    'pepper spray', 'switchblade', 'butterfly knife',
    'firework', // 2026-09-25-ROUND2, mirrors backend FACEBOOK weapons rule edit
  ];
  const FB_WEAPON_EXCLUDE_KEYWORDS = [
    'kitchen', 'cutlery', 'multitool', 'multi-tool', 'butter knife',
    'chef knife', 'paring knife', 'bread knife', 'steak knife',
  ];
  // 2026-09-25-ROUND2 FIX (real pre-existing mirror gap, not new this session -- found while
  // doing a harder second-pass audit): this file never had a client-side twin of the backend's
  // FACEBOOK ALCOHOL/TOBACCO/DRUGS/ADULT/ANIMAL rule at all, despite every other backend FACEBOOK
  // rule having one here. This is the one gate that runs immediately before Facebook's own form
  // is filled in -- exactly the gap class that caused the original dagger incident, just for a
  // different category this time. Kept in sync with marketplaceEligibilityRules.ts's FACEBOOK
  // alcohol/animal rule, including the 2026-09-25-ROUND2 scrimshaw/whalebone/baleen addition.
  const FB_ALCOHOL_ANIMAL_NAME_KEYWORDS = [
    'alcohol', 'liquor', 'wine', 'beer', 'tobacco', 'cigarette', 'cigar',
    'vape', 'e-cigarette', 'narcotic', 'prescription drug',
    'taxidermy', 'ivory', 'mounted head', 'rhino horn', 'scrimshaw', 'whalebone', 'baleen',
    'pornographic', 'sex toy',
  ];
  // 2026-12-23, mirrors the backend's tobacco sign/poster/advert/empty-tin carve-out (marketplaceEligibilityRules.ts isMemorabiliaOnly).
  const FB_PRODUCT_WORDS = ['tobacco', 'cigarette', 'cigar'];
  // 2026-09-25-ROUND2, mirrors the new FACEBOOK HISTORICAL ARTIFACTS / CULTURAL HERITAGE rule.
  const FB_ARTIFACT_NAME_KEYWORDS = ['historical artifact', 'ancient artifact', 'archaeological artifact', 'cultural heritage artifact', 'arrowhead'];
  // 2026-09-25-ROUND2, mirrors the new FACEBOOK HUMAN REMAINS rule.
  const FB_HUMAN_REMAINS_NAME_KEYWORDS = ['human skull', 'human bone', 'human remains', 'human hair'];
  const FB_HUMAN_REMAINS_EXCLUDE_KEYWORDS = ['wig', 'hair extension', 'weave', 'ponytail extension', 'clip-in'];
  // Added 2026-09-26, mirrors the new FACEBOOK FINANCIAL/EDUCATIONAL DOCUMENTS, VOUCHERS &
  // COUPONS rule in marketplaceEligibilityRules.ts -- narrow compound phrases only (not bare
  // 'certificate'/'voucher'/'coupon'), see that rule's own comment for why.
  const FB_DOCUMENTS_NAME_KEYWORDS = ['stock certificate', 'share certificate', 'diploma', 'professional certificate', 'gift voucher', 'discount coupon'];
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
  function facebookRestrictionReason(category, title) {
    const haystack = (String(category || '') + ' ' + String(title || '')).toLowerCase();
    if (!haystack.trim()) return null;
    if (FB_COIN_CURRENCY_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))
        && !FB_COIN_CURRENCY_EXCLUDE_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing coins or currency (Commerce Policy).';
    }
    if (FB_WEAPON_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))
        && !FB_WEAPON_EXCLUDE_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing weapons, ammunition, or explosives (Commerce Policy).';
    }
    // 2026-12-24, mirrors the backend: empty containers and decor named after the product are not the product.
    const fbHasContents = /\b(sealed|unopened|unsmoked|full|carton|vape|e-cigarette)\b|\b(with|of)( \d+)? (cigars|cigarettes|tobacco|beer|wine|liquor)\b|\b(bottle|case) of\b|\b\d+[ -]?packs?\b/i.test(haystack);
    // Tobacco is judged by what the thing is, not by the word (mirrors the backend).
    // fb-tobacco:start (identical in the backend and the extension; a test compares them)
    const FB_TOBACCO_WORD = /\b(tobacco|cigarettes?|cigarillos?|cigars?|snuff)\b/;
    const FB_TOBACCO_GEAR = /\b(tobacco|smoking) pipes?\b(?![ -](rack|stand|holder|tin|box|rest|cabinet|jar))|\brolling (papers?|machines?)\b|\bhookahs?\b/;
    const FB_TOBACCO_HELD = /\b(sealed|unopened|unsmoked|full|carton|vape|e-cigarette)\b|\b(with|of)( \d+)? (cigars|cigarettes|tobacco)\b|\b\d+[ -]?packs?\b|\b(cigars|cigarettes|cigarillos) in\b/;
    const FB_TOBACCO_ADVERT = /\b(sign|signage|poster|banner|advertisement|advertising|advert|ads?|memorabilia)s?\b/;
    const FB_TOBACCO_PACKAGE = /\b(pouch(es)?|packs?|packets?|bags?)\b/;
    const FB_TOBACCO_OBJECT = /\b(empty|tin|box|case|can|canister|jar|humidor|crate|display|label|lighter|ashtray|ash tray|holder|cutter|card|band|bin|rack|stand|dispenser|tray|mirror|clock|thermometer|calendar|print|photo|book|felt|matchbook|store|statue|figure|figurine|shirt|hat|cap|jacket|windbreaker|vest|sweatshirt|apparel|mold|press)(es|s)?\b/;
    const FB_TOBACCO_NAMED = /\b(cigarettes?|cigarillos?|cigars?|snuff|(chewing|pipe|loose|rolling|smoking|leaf) tobacco|tobacco leaf)\b/;
    const fbTobaccoVerdict = (text) => {
      const t = text.toLowerCase();
      if (FB_TOBACCO_ADVERT.test(t) && !FB_TOBACCO_HELD.test(t) && (!FB_TOBACCO_PACKAGE.test(t) || /\b(advertising|tin|wall|porcelain|metal|framed) (advertising )?(sign|poster|banner)\b/.test(t))) return 'ok';
      if (FB_TOBACCO_GEAR.test(t)) return 'blocked';
      if (!FB_TOBACCO_WORD.test(t)) return 'ok';
      if (FB_TOBACCO_HELD.test(t)) return 'blocked';
      if (FB_TOBACCO_PACKAGE.test(t)) {
        if (/\bempty\b/.test(t)) return 'ok';
        return /\b(vintage|vtg|antique)\b/.test(t) && !/\b(cigarettes?|cigars?)\b/.test(t) ? 'ok' : 'confirm';
      }
      if (/\b(cigars|cigarettes|cigarillos)[ -](box|tin|case)\b/.test(t) && !/\bempty\b/.test(t)) return 'confirm';
      if (FB_TOBACCO_OBJECT.test(t)) return 'ok';
      return FB_TOBACCO_NAMED.test(t) ? 'blocked' : 'ok';
    };
    // fb-tobacco:end
    const tobacco = fbTobaccoVerdict(haystack);
    if (tobacco === 'confirm') return 'This may still hold tobacco, which Facebook does not allow. If it is empty, put the word empty in the title.';
    if (tobacco === 'blocked') return 'Facebook Marketplace does not allow listing alcohol, tobacco, drugs, adult content, or certain animal products (Commerce Policy).';
    const fbNamedAfter = [...FB_PRODUCT_WORDS, ...(!fbHasContents && /\b(sign|signage|poster|banner|advertisement|advertising|advert|ads?|memorabilia|stein|lamp|light)s?\b/i.test(haystack) ? ['alcohol', 'alcoholic', 'liquor', 'wine', 'winery', 'beer'] : [])];
    if (FB_ALCOHOL_ANIMAL_NAME_KEYWORDS.some((kw) => !fbNamedAfter.includes(kw) && fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing alcohol, tobacco, drugs, adult content, or certain animal products (Commerce Policy).';
    }
    if (FB_SUPPLEMENT_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing unsafe supplements, weight-loss/skin-whitening products, or controlled hormonal products (Commerce Policy).';
    }
    if (FB_RECALLED_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing products subject to a safety recall (Commerce Policy).';
    }
    if (FB_HAZMAT_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing hazardous materials (Commerce Policy).';
    }
    if (FB_GAMBLING_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing lottery tickets, raffle entries, or gambling-related items (Commerce Policy).';
    }
    if (FB_COUNTERFEIT_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing counterfeit, replica, or stolen goods (Commerce Policy).';
    }
    if (FB_GIFTCARD_DIGITAL_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing gift cards, digital goods/accounts, or resold event tickets (Commerce Policy).';
    }
    if (FB_POLICE_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing law enforcement, government, or military identification, badges, or uniforms (Commerce Policy, precautionary).';
    }
    if (FB_ARTIFACT_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing historical or cultural heritage artifacts (Commerce Policy).';
    }
    if (FB_HUMAN_REMAINS_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))
        && !FB_HUMAN_REMAINS_EXCLUDE_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing human body parts or remains (Commerce Policy).';
    }
    if (FB_DOCUMENTS_NAME_KEYWORDS.some((kw) => fasKeywordMatch(haystack, kw))) {
      return 'Facebook Marketplace does not allow listing financial documents, educational/professional certificates, or vouchers and coupons (Commerce Policy).';
    }
    return null;
  }
  // Added S-FB-COMPLIANCE-AUDIT-2026-09-18 (see marketplaceEligibilityRules.ts for full
  // sourcing/reasoning per category -- kept literally in sync here).
  const FB_SUPPLEMENT_NAME_KEYWORDS = ['steroid', 'anabolic', 'human growth hormone', 'hgh', 'ephedra', 'dhea', 'comfrey', 'diet pill', 'skin whitening cream', 'skin bleaching cream'];
  const FB_RECALLED_NAME_KEYWORDS = ['recalled', 'recall notice', 'subject to recall'];
  const FB_HAZMAT_NAME_KEYWORDS = ['hazmat', 'flammable', 'toxic chemical', 'radioactive', 'damaged battery', 'swollen battery'];
  const FB_GAMBLING_NAME_KEYWORDS = ['lottery ticket', 'raffle ticket', 'casino chip'];
  const FB_COUNTERFEIT_NAME_KEYWORDS = ['counterfeit', 'replica', 'knockoff', 'bootleg', 'stolen'];
  const FB_GIFTCARD_DIGITAL_NAME_KEYWORDS = ['gift card', 'streaming account', 'game account', 'software key', 'digital download', 'event ticket resale'];
  // Added 2026-09-25 -- mirrors the new FACEBOOK LAW ENFORCEMENT / GOVERNMENT IMPERSONATION
  // rule in marketplaceEligibilityRules.ts (kept in sync manually, same as every other list in
  // this file -- see that rule's own comment for full sourcing/caveats: precautionary, Meta's
  // live policy text could not be re-fetched this session to get a direct quote).
  const FB_POLICE_NAME_KEYWORDS = ['police badge', 'police uniform', 'police insignia', 'law enforcement badge', 'military uniform', 'government id', 'security badge'];
  function isFacebookRestrictedItem(category, title) {
    return facebookRestrictionReason(category, title) !== null;
  }

  const realClick = SEL.realClick; // shared with fas-remove.js -- see fas-selectors.js

  function waitFor(getter, timeout = 12000) {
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

  // React-controlled inputs ignore a plain .value = x; use the native setter then
  // dispatch input so React's onChange fires.
  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // S-EXT-TYPING-FILL (2026-09-20): fills Title/Price/Description by typing the value one character at
  // a time through the same native setter, firing keydown/input/keyup per character with a 40-120ms gap
  // (humanPause, defined below; function declarations are hoisted), then one trailing 'change' so
  // React's final onChange still fires. This matches how the form is normally used, so Facebook's
  // field validation and character counters update as they do for a person typing. History: a
  // Facebook account was checkpointed for "automated behavior" the same day this was added; the exact
  // cause was never established, and this change is not claimed to prevent that.
  async function fillText(labelText, value) {
    if (value === undefined || value === null || value === '') return true;
    const el = SEL.fieldByLabel(labelText);
    if (!el) return false;
    el.focus();
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    const text = String(value);
    let typed = '';
    for (const ch of text) {
      typed += ch;
      el.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
      setter.call(el, typed);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true }));
      await humanPause(40, 120);
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(120);
    return true;
  }

  async function selectCombo(labelText, value) {
    if (!value) return true;
    const combo = SEL.comboByLabel(labelText);
    if (!combo) return false;
    await realClick(combo);
    try {
      const opt = await waitFor(() => SEL.optionByText(value), 3000);
      await realClick(opt);
      await sleep(150);
      return true;
    } catch (e) {
      // Close the open listbox; category/condition is best-effort, never a blocker.
      await realClick(document.body);
      return false;
    }
  }

  // Facebook REQUIRES Condition. The backend (extensionController.toFacebookCondition) already
  // maps our enum to Facebook's exact option labels ("New" / "Used - Like New" / "Used - Good" /
  // "Used - Fair"), so item.condition normally arrives pre-formatted. This map is a defensive,
  // case-insensitive fallback in case a raw enum value (NEW / USED / USED_GOOD ...) ever reaches
  // the extension directly, and it passes through already-formatted FB labels untouched.
  const FB_CONDITIONS = ['New', 'Used - Like New', 'Used - Good', 'Used - Fair'];
  function mapCondition(raw) {
    const v = String(raw == null ? '' : raw).trim();
    if (!v) return null;
    const exact = FB_CONDITIONS.find((c) => c.toLowerCase() === v.toLowerCase());
    if (exact) return exact;
    switch (v.toUpperCase().replace(/[\s-]+/g, '_')) {
      case 'NEW': return 'New';
      case 'USED_LIKE_NEW':
      case 'LIKE_NEW':
      case 'REFURBISHED': return 'Used - Like New';
      case 'USED_FAIR':
      case 'FAIR':
      case 'PARTS_OR_REPAIR': return 'Used - Fair';
      case 'USED':
      case 'USED_GOOD':
      case 'GOOD': return 'Used - Good';
      default: return 'Used - Good'; // unknown USED variant -> sensible default
    }
  }

  // True once Facebook's Condition combo displays the chosen value (its floating "Condition"
  // label persists and the selected text is appended to the trigger's accessible text).
  function comboShowsValue(labelText, value) {
    const combo = SEL.comboByLabel(labelText);
    if (!combo) return false;
    return SEL.norm(combo.textContent).includes(SEL.norm(value));
  }

  // Condition is a REQUIRED Facebook field, so it gets the fail-loud treatment (unlike Category,
  // which is genuinely optional). Root cause of the intermittent stall (observed live 2026-07-16:
  // same item filled "New" on one run, left blank on the next): selectCombo() opened the combo
  // exactly once and, if Facebook's React hadn't attached the combobox's click handler yet OR the
  // CDP open-click raced FB's own handlers, the listbox never rendered, optionByText timed out,
  // and the miss was swallowed silently -- leaving Next disabled and the run dying LATER on a
  // misleading "Category may still be unset" error at the step-transition check. This retries the
  // open+select up to 3 times, waiting for the listbox to actually render each attempt (mirroring
  // how the Delivery/weight steps wait), verifies the value took, and hard-errors HERE if it still
  // can't be set -- stopping loudly at the right step instead of proceeding into a disabled Next.
  async function selectConditionRequired(rawValue) {
    const value = mapCondition(rawValue);
    if (!value) {
      throw hardError('Item details', 'This item has no condition set, but Facebook requires one -- set the item\'s condition in FindA.Sale, then try again.');
    }
    if (comboShowsValue(LABELS.condition, value)) return true; // already set (e.g. re-entry after a stop)
    let clicked = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const combo = SEL.comboByLabel(LABELS.condition);
      if (!combo) { await sleep(400); continue; } // combo not rendered yet -- wait and retry
      await realClick(combo);
      let opt = null;
      try { opt = await waitFor(() => SEL.optionByText(value), 2500); } catch (e) { opt = null; }
      if (opt) {
        await realClick(opt);
        clicked = true;
        await sleep(250);
        if (comboShowsValue(LABELS.condition, value)) return true; // confirmed set
      }
      // Missed this round -- close any open listbox before retrying so the next open is clean.
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(400);
    }
    // We clicked a rendered, matching option via trusted (CDP) input at least once but the trigger
    // text couldn't be confirmed -- treat as set rather than risk a false stop on a listing that
    // actually filled. Only a genuine never-opened / no-option-rendered case falls through to the
    // hard error below (the exact silent-miss that caused the stall).
    if (clicked) return true;
    throw hardError('Item details', 'Couldn\'t set the required Condition ("' + value + '") -- the dropdown didn\'t open or had no matching option after several tries. Set the condition yourself, then reopen the extension to continue.');
  }

  // Facebook's Category field renders AI-suggested chips (div[role="button"]), not the
  // [role="option"] listbox selectCombo() expects — confirmed live 2026-07-15 (see
  // fas-selectors.js categoryChips/bestTextMatch). This tries the chip path first, falls back to
  // the old listbox path in case FB shows a normal dropdown for some listing types, and — if
  // neither finds a confident match — returns the live suggestion text so fillItem() can tell
  // the organizer what to pick instead of silently leaving Category empty.
  // True while Facebook's inline "Please select a category" validation prompt is still on screen
  // -- used to confirm the chip click actually registered a category before we advance.
  function categoryPromptShowing() {
    return /please select a category/i.test((document.body && document.body.innerText) || '');
  }

  // Independent positive confirmation that a category actually registered. Do NOT trust the
  // document.body.innerText "please select a category" scan alone: clicking FB's description-field
  // prompt briefly mutates page text enough to make that string vanish, faking success (confirmed
  // live 2026-07-17). Returns the name of the positive signal that passed, or null if none did.
  function categorySetSignal(combo, pickedText) {
    const want = SEL.norm(pickedText || '');
    // (a) the Category combobox now DISPLAYS the picked value (not just the bare "Category" label).
    const comboTxt = SEL.norm((combo && combo.textContent) || '');
    if (want && comboTxt !== 'category' && comboTxt.indexOf(want) !== -1) return 'combo-value';
    // (b) alternative signal: Facebook's step "Next" button is no longer disabled.
    const next = SEL.elementByText('Next');
    if (next && !SEL.isDisabled(next)) return 'next-enabled';
    return null;
  }

  // A category click counts as success ONLY when BOTH hold: (a) the "please select a category"
  // prompt is gone, AND (b) an independent positive signal (categorySetSignal) confirms it.
  // Returns the passing signal name (truthy) or null.
  function categoryConfirmed(combo, pickedText) {
    if (categoryPromptShowing()) return null;
    return categorySetSignal(combo, pickedText);
  }

  async function selectCategory(value) {
    const combo = SEL.comboByLabel(LABELS.category);
    if (!combo) return { ok: !value, suggestions: [] }; // structural miss only matters if FB actually requires a value we can't set
    // PERSISTENT-CHIP-FIRST (confirmed live 2026-07-17): FB renders its top category suggestion as
    // an always-visible div[role="button"] chip beneath the Category field. A DIRECT real click on
    // that chip -- WITHOUT opening the combobox -- SETS the category and clears the "Please select
    // a category" prompt (verified live: prompt gone, combo text became the category). Opening the
    // combobox FIRST swaps the UI (category search field/modal), so the persistent chip is no
    // longer a valid target and the pick fails -> Category stays unset -> FB blocks "Next". So we
    // try the persistent chip BEFORE ever opening the combo.
    // POLL for a persistent chip before concluding there is none. FB renders its suggested
    // category chip a beat AFTER title/description are filled; snapshotting once can run before the
    // chip exists (length 0) and wrongly fall through to opening the combo -- which swaps the UI
    // and leaves Category unset (confirmed live 2026-07-17). Wait up to ~5s for the chip to appear.
    const t0 = Date.now();
    // Wait for the RIGHT persistent chip: poll (via waitFor's MutationObserver) until a CONFIDENT
    // bestTextMatch against `value` appears. FB renders its real category chip a beat AFTER
    // title/description fill; the junk description-field prompt renders first. We NEVER click
    // persistent[0] blindly when we have a value to match -- that previously grabbed the
    // "attract more interest..." prompt and faked success (confirmed live 2026-07-17).
    let confidentPick = null;
    if (value) {
      try {
        confidentPick = await waitFor(
          () => SEL.bestTextMatch(SEL.persistentCategoryChips(combo), value), 6000);
      } catch (e) { /* no confident chip in time -- fall through to the combo path below */ }
    } else {
      // No value to match against -- keep prior no-value behavior: click FB's own top persistent
      // suggestion (persistent[0]) if one appears.
      try { await waitFor(() => SEL.persistentCategoryChips(combo).length > 0, 5000); } catch (e) { /* none */ }
      confidentPick = (SEL.persistentCategoryChips(combo) || [])[0] || null;
    }
    if (confidentPick) {
      const pickText = SEL.norm(confidentPick.textContent);
      console.info('[FAS category] persistent chip chosen:', JSON.stringify(pickText),
        '(confident match:', !!value, ') after', (Date.now() - t0) + 'ms');
      await realClick(confidentPick); // direct CDP click -- combobox is NOT opened
      await sleep(200);
      let signal = value ? categoryConfirmed(combo, pickText)
                         : (!categoryPromptShowing() ? 'prompt-cleared' : null);
      if (signal) {
        console.info('[FAS category] category SET -- confirmation signal:', signal);
        return { ok: !!value, suggestions: [] };
      }
      // Not confirmed -- retry ONCE with a freshly-fetched chip (fresh coords; the first realClick
      // scrolls the page, so the original element's cached rect can be stale).
      console.info('[FAS category] confirmation failed after first click -- retrying with fresh chip');
      const fresh = value ? SEL.bestTextMatch(SEL.persistentCategoryChips(combo), value)
                          : ((SEL.persistentCategoryChips(combo) || [])[0] || null);
      if (fresh) {
        const freshText = SEL.norm(fresh.textContent);
        await realClick(fresh);
        await sleep(200);
        signal = value ? categoryConfirmed(combo, freshText)
                       : (!categoryPromptShowing() ? 'prompt-cleared' : null);
        if (signal) {
          console.info('[FAS category] category SET on retry -- confirmation signal:', signal);
          return { ok: !!value, suggestions: [] };
        }
      }
      // Chip path unconfirmed; fall through to opening the combo.
      console.info('[FAS category] persistent chip clicks not confirmed -- falling back to combo path');
    } else {
      console.info('[FAS category] no confident persistent chip within timeout -- opening combo');
    }
    // FALLBACK: no persistent chip (or the direct click didn't take). Open the combo and use the
    // union of persistent + newly-appeared chips -- FB renders its top category suggestion as a
    // PERSISTENT chip already present before the combo is clicked, which the old before/after diff
    // (chipsAfter) missed, leaving Category UNSET and stalling the whole listing at "Item details"
    // (confirmed live 2026-07-17, see fas-selectors.js categoryChips).
    const chips = await SEL.categoryChips(combo, () => realClick(combo), 500);
    if (!chips.length) {
      if (!value) { await realClick(document.body); return { ok: true }; }
      try {
        const opt = await waitFor(() => SEL.optionByText(value), 2000);
        await realClick(opt);
        await sleep(150);
        return { ok: true };
      } catch (e) {
        await realClick(document.body);
        return { ok: false, suggestions: [] };
      }
    }
    // Facebook REQUIRES a category to proceed past Item details -- confirmed live 2026-07-15
    // (Next silently no-ops with a "Please select a category" inline prompt otherwise). Try to
    // match our value against Facebook's own suggestion chips; if there's no value at all, or
    // no confident match, fall back to Facebook's own top-ranked suggestion (chips[0]) rather
    // than leaving it empty -- an unconfident pick is still far better than a run that can never
    // advance. For the confirmed single-visible-chip case this MUST click that chip.
    const match = value ? SEL.bestTextMatch(chips, value) : null;
    const picked = match || chips[0];
    await realClick(picked);
    await sleep(200);
    // Confirm the pick registered -- do NOT trust the "please select a category" innerText scan
    // alone (see categoryConfirmed). If unconfirmed (prompt lingering OR no positive signal),
    // re-collect chips and try once more before giving up.
    if (!categoryConfirmed(combo, SEL.norm(picked.textContent))) {
      console.info('[FAS category] combo pick unconfirmed -- re-collecting chips and retrying once');
      const chips2 = await SEL.categoryChips(combo, () => realClick(combo), 500);
      if (chips2.length) {
        const retry = (value ? SEL.bestTextMatch(chips2, value) : null) || chips2[0];
        await realClick(retry);
        await sleep(200);
      }
    }
    return { ok: !!match, suggestions: match ? [] : chips.map((c) => SEL.norm(c.textContent)).filter(Boolean) };
  }

  // Facebook takes 10 photos per listing. They are attached in the item's own order.
  const FB_PHOTO_LIMIT = 10;
  async function injectPhotos(allUrls) {
    const urls = (allUrls || []).slice(0, FB_PHOTO_LIMIT);
    if (!urls.length) { T('warn', 'fb_photos_none', 'This item has no photo URLs, so no photos were attached.'); return false; }
    let resp = await chrome.runtime.sendMessage({ type: 'fetchPhotos', urls });
    // One more try when some photos did not download.
    if (!resp || !resp.ok || !resp.dataUrls || resp.dataUrls.length < urls.length) resp = await chrome.runtime.sendMessage({ type: 'fetchPhotos', urls });
    if (!resp || !resp.ok || !resp.dataUrls.length) { T('warn', 'fb_photos_fetch_failed', 'Could not download the item photos from FindA.Sale.', { requested: urls.length, ok: !!(resp && resp.ok), got: resp && resp.dataUrls ? resp.dataUrls.length : 0 }); return false; }
    const input = SEL.photoInput();
    if (!input) { T('warn', 'fb_photo_input_missing', 'Photos downloaded, but Facebook\'s photo upload control was not found on the page.', { photos: resp.dataUrls.length }); return false; }
    const dt = new DataTransfer();
    resp.dataUrls.forEach((durl, i) => {
      const [meta, b64] = durl.split(',');
      const type = (meta.match(/data:(.*?);/) || [])[1] || 'image/jpeg';
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
      dt.items.add(new File([bytes], 'photo-' + (i + 1) + '.jpg', { type }));
    });
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    T('info', 'fb_photos_attached', 'Handed ' + resp.dataUrls.length + ' of ' + urls.length + ' photo(s) to Facebook\'s upload control.', { requested: urls.length, attached: resp.dataUrls.length });
    return resp.dataUrls.length === urls.length;
  }

  // ---- overlay UI ----
  let bar;
  function overlay(html) {
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'fas-bar';
      bar.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:340px;' +
        'background:#1f2a24;color:#f3f5f2;border:1px solid #3c8c5a;border-radius:12px;padding:14px 16px;' +
        'font:14px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.4)';
      document.documentElement.appendChild(bar);
    }
    bar.innerHTML = html;
  }
  function btn(id, label, primary) {
    return '<button id="' + id + '" style="margin-top:10px;margin-right:8px;padding:7px 12px;border-radius:8px;border:none;cursor:pointer;' +
      'font-weight:600;font-size:13px;background:' + (primary ? '#3c8c5a' : '#3a4842') + ';color:#fff">' + label + '</button>';
  }

  // ---- queue-advance countdown (2026-08-30) ----
  // Purely cosmetic -- background.js already runs a 10-25s pacing pause between items
  // (S-EXT-QUEUE-PACING, deliberately tuned to avoid a machine-gun posting pattern) and its own
  // comment already flagged the gap this closes: "no on-page waiting indicator yet ... would
  // read as broken to a non-technical organizer watching the tab" (Patrick confirmed live --
  // couldn't tell if a run had stalled or was just in this pause). This does NOT control or
  // change the pacing timing in any way -- it only reflects the same countdown background.js is
  // already running, via a one-way notification (see humanQueueDelay() in background.js). Stops
  // itself the moment it reaches zero; any other overlay() call after that simply shows normally.
  let queueDelayInterval = null;
  function clearQueueDelayCountdown() {
    if (queueDelayInterval) { clearInterval(queueDelayInterval); queueDelayInterval = null; }
  }
  function startQueueDelayCountdown(totalMs) {
    clearQueueDelayCountdown();
    const deadline = Date.now() + Math.max(0, Number(totalMs) || 0);
    const renderTick = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      if (!bar) {
        bar = document.createElement('div');
        bar.id = 'fas-bar';
        bar.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:340px;' +
          'background:#1f2a24;color:#f3f5f2;border:1px solid #3c8c5a;border-radius:12px;padding:14px 16px;' +
          'font:14px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.4)';
        document.documentElement.appendChild(bar);
      }
      bar.innerHTML = '<b>FindA.Sale</b> — pacing pause before the next item: ' + remaining + 's (this is normal, not a stall)…';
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

  async function humanPause(minMs, maxMs) {
    await sleep(minMs + Math.random() * (maxMs - minMs));
  }

  function hardError(step, detail) {
    const e = new Error(detail || ('Could not find what I expected on the ' + step + ' step.'));
    e.fasStep = step;
    return e;
  }

  // FB's Package weight step (Delivery) -- see fas-selectors.js weightExactLink /
  // weightExactInputs. Converts raw ounces into whole lb + remaining oz for Facebook's
  // exact-weight text inputs (2026-07-18 fix -- replaces the old fixed-bucket-radio approach,
  // see fillDeliveryStep).
  // 2026-07-23 fix (Patrick live report -- "la15r amplifier" quoted 6lb shipping when the real
  // item is 17+lb): this used to silently default to 24oz (1lb 8oz) whenever oz was missing,
  // on the theory that FB reconciles any difference against actual weight at ship time. That
  // theory was wrong for a 6lb-guess-vs-17lb-real gap -- FB buys a PREPAID label sized off
  // whatever weight it's given, so a bad guess here means an underpaid label, not a low-stakes
  // rounding error. Callers must now pass a real, already-validated oz value (see the
  // noConfirmedWeight guard in fillDeliveryStep, which routes blank-weight items to Local
  // pickup before ever reaching this function) -- this function no longer invents one.
  function ozToLbOz(oz) {
    const total = Math.max(0, Math.round(oz));
    const lb = Math.floor(total / 16);
    const remOz = total % 16;
    return { lb: lb, oz: remOz, label: lb + ' lb ' + remOz + ' oz' };
  }

  // Wait for `getter()` to find an element, pause (human-paced), then click it -- but re-run
  // `getter()` fresh immediately before the click rather than reusing the element captured
  // earlier. Confirmed live 2026-07-15: Facebook's React can replace a just-opened modal's
  // contents shortly after it renders, so a reference captured by `waitFor` and clicked after
  // even a few hundred ms can be silently detached -- the click fires, nothing happens, no
  // error is thrown, and the run falsely believes it succeeded. Re-querying right before the
  // click closes that gap.
  async function waitThenClick(getter, step, detail, timeout) {
    let el;
    try {
      el = await waitFor(getter, timeout || 8000);
    } catch (e) {
      throw hardError(step, detail);
    }
    await humanPause(350, 800);
    const fresh = getter() || el;
    await realClick(fresh);
    return fresh;
  }

  // Click a step-advance button ("Next" / "Publish" / "Update") by its exact accessible text.
  // Not finding it within timeout is always a HARD ERROR per ADR-084's 2026-07-15 amendment --
  // there is no safe way to keep going if Facebook's own navigation control isn't where expected.
  function clickButton(text, step, timeout) {
    return waitThenClick(() => SEL.elementByText(text), step, 'Couldn\'t find the "' + text + '" button.', timeout);
  }

  // Agreeing to Facebook's Shipping Terms is the organizer's decision. When the page says a button press means agreeing,
  // the extension does not press it: the organizer does, and the run carries on once Facebook has moved on.
  const SHIPPING_TERMS_TEXT = /agree to [^.]{0,80}shipping terms/i;
  const TERMS_WAIT_MS = 10 * 60 * 1000;
  function shippingTermsShown() {
    return SHIPPING_TERMS_TEXT.test(String((document.body && document.body.innerText) || '').replace(/\s+/g, ' '));
  }
  async function clickNext(step) {
    if (!shippingTermsShown()) { await clickButton('Next', step); return; }
    const before = location.href;
    T('warn', 'fb_shipping_terms', 'Facebook asks for agreement to its Shipping Terms here. Waiting for the organizer to read them and press Next.');
    overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:13px">Facebook says pressing <b>Next</b> here agrees to its Shipping Terms. FindA.Sale never accepts terms for you. Read them, then press Facebook\'s Next button yourself and the listing carries on.</div>');
    await waitFor(() => (location.href !== before ? true : null), TERMS_WAIT_MS)
      .catch(() => { throw hardError(step, 'Facebook is waiting on your answer to its Shipping Terms. Press Next on Facebook yourself if you accept them.'); });
  }

  // Confirm Facebook's own URL actually carries the expected ?step=... param -- the real
  // signal that a Next click landed, not just "a Next button exists somewhere" (ambiguous,
  // since several steps share that label -- see fillItem's step-transition comments).
  function waitForStep(stepName, timeout) {
    return waitFor(() => (location.href.indexOf('step=' + stepName) !== -1 ? true : null), timeout);
  }

  // Delivery step: pick the weight bucket. Shipping carrier + Shipping option self-populate
  // with Facebook's own sensible defaults once a weight is set (confirmed live 2026-07-15 --
  // "Prepaid shipping label" and a real carrier quote both appear automatically) so no separate
  // fill is needed for those two fields.
  //
  // ADR-084 amendment 2026-07-15 (Part B) -- mirrors eBay's LOCAL_PICKUP_ONLY handling
  // (Item.ebayShippingOverride, same field/values eBay already reads): when set, switch
  // Facebook's own "Delivery method" dropdown (default "Shipping & local pickup", confirmed
  // live) to its local-pickup option instead, and skip the weight/carrier sub-flow entirely --
  // there is no shipping label to configure for a pickup-only item. Facebook's exact option
  // wording was NOT live-verified this dispatch (creating a throwaway test listing to inspect
  // it was correctly blocked as a real-world action) -- matched by fuzzy substring ("pickup")
  // via the existing optionByText fallback rather than an exact hardcoded string, and this is a
  // HARD ERROR (not an auto-resolve) if no matching option is found, since silently leaving an
  // item shippable when the organizer marked it pickup-only is a real incorrect listing, not a
  // low-stakes guess like Category.
  async function fillDeliveryStep(item) {
    // 2026-07-23 fix (Patrick live report -- "la15r amplifier" quoted 6lb shipping when the
    // real item is 17+lb, correction: Patrick wants blank weight to auto-route to Local pickup,
    // not a hard stop): item.packageWeightOz is blank ONLY when Patrick deliberately left the
    // real weight unset -- that's the whole point of leaving it blank. The backend
    // (extensionController.ts getExtensionItems) already sets item.shippingOverride =
    // 'LOCAL_PICKUP_ONLY' whenever packageWeightOz is null, but don't rely on the backend alone
    // (this exact contract has had 5 separate bugfix commits today) -- check packageWeightOz
    // directly here too so a blank weight always lands on Local pickup, even if shippingOverride
    // is ever wrong or stale.
    const noConfirmedWeight = item.packageWeightOz === undefined || item.packageWeightOz === null || isNaN(item.packageWeightOz);
    if (item.shippingOverride === 'LOCAL_PICKUP_ONLY' || noConfirmedWeight) {
      T('info', 'fb_delivery_decision', 'Choosing local pickup instead of shipping.', { shippingOverride: item.shippingOverride || null, noConfirmedWeight: noConfirmedWeight });
      // 2026-07-16 fix (DOM-verified live): open FB's "Delivery method" dropdown, then UNCHECK the
      // "Shipping" item (leaving "Local pickup" checked). FB renders these as role="menuitemcheckbox"
      // items inside the opened combo -- NOT role="option" (old optionByText('pickup') never matched)
      // and NOT role="checkbox". Both are aria-checked=true by default.
      await waitThenClick(() => SEL.comboByLabel('Delivery method'), 'Delivery',
        'Couldn\'t find the Delivery method control.', 8000);
      await humanPause(300, 600); // let the dropdown menu render
      const shipItem = await waitFor(() => SEL.menuCheckboxByText('Shipping'), 5000);
      if (!shipItem) {
        throw hardError('Delivery', 'Couldn\'t find the "Shipping" option in the Delivery method menu -- Facebook\'s layout may have changed.');
      }
      if (SEL.isMenuChecked(shipItem)) { await SEL.realClick(shipItem); await humanPause(300, 600); }
      const pickupItem = SEL.menuCheckboxByText('Local pickup');
      if (pickupItem && !SEL.isMenuChecked(pickupItem)) { await SEL.realClick(pickupItem); await humanPause(300, 600); }
      // Close the menu so the step's Next control is reachable again.
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await humanPause(300, 600);
      T('info', 'fb_delivery_pickup', 'Delivery set to local pickup only.', { reason: item.shippingOverride === 'LOCAL_PICKUP_ONLY' ? 'organizer chose pickup only' : 'no confirmed package weight' });
      return { mode: 'pickup' };
    }

    // 2026-08-30 fix (Patrick live report -- Winfield Cigarettes thermometer sign, $775,
    // 32oz confirmed weight, stalled with "Couldn't find the shipping label control."):
    // this branch used to assume a real confirmed weight always means Facebook will offer a
    // "Select shipping label" control. Live DOM evidence from that stall shows Facebook had
    // ALREADY defaulted the item to Local-pickup-only on its own -- "Delivery method" already
    // read "Local pickup" with Shipping unchecked -- before this code ever touched the
    // dropdown, so no shipping-label control exists to find. Two plausible Facebook-side
    // causes (not distinguished here, root cause unconfirmed -- the fix below is correct
    // either way): a per-item value/insurance cap on prepaid-label eligibility, or a content/
    // category restriction on tobacco-branded advertising (Facebook already restricts a
    // different category outright -- see isFacebookRestrictedCoinOrCurrencyItem above -- so a
    // narrower shipping-only restriction on cigarette-branded items is plausible). Rather than
    // guessing which, detect Facebook's own resulting state: if the shipping-label control
    // never appears, check whether "Delivery method" already reads pickup-only. If so, accept
    // it as a legitimate Facebook-side outcome (not a bug in this extension) and continue in
    // pickup mode. If the combo shows anything else, this is still a genuine unexplained
    // failure -- keep the original hard error, per this file's "never silently guess" rule.
    const shippingLabelControl = await waitFor(() => SEL.elementByText('Select shipping label'), 8000).catch(() => null);
    if (!shippingLabelControl) {
      const deliveryCombo = SEL.comboByLabel('Delivery method');
      const comboText = deliveryCombo ? (deliveryCombo.getAttribute('aria-label') || deliveryCombo.textContent || '').toLowerCase() : '';
      const looksPickupOnly = comboText.indexOf('pickup') !== -1 && comboText.indexOf('shipping') === -1;
      if (looksPickupOnly) {
        T('warn', 'fb_delivery_fb_pickup_only', 'Facebook already set this item to local pickup only (no shipping-label control appeared). Accepting it; the item may be price or category restricted from Facebook shipping.');
        console.warn('[FAS] Delivery: Facebook defaulted this item to Local-pickup-only on its own (no shipping-label control ever appeared) -- accepting as pickup mode, not treating as a failure. Item may be price- or category-restricted from FB shipping; not FindA.Sale-side.');
        return { mode: 'pickup', fbRestrictedShipping: true };
      }
      throw hardError('Delivery', 'Couldn\'t find the shipping label control.');
    }
    // BUG FIX (same session, found immediately live -- Mad Max NES cart, 8oz, stalled next on
    // "Couldn't find the Package weight control."): the version of this block that only checked
    // for the control above never actually CLICKED it -- the original waitThenClick() did both
    // find-and-click, and this replacement dropped the click. Without the click the "Change
    // shipping method" modal never opens, so the very next line's Package-weight lookup always
    // fails for any item that legitimately has a real shipping label to select. Re-query fresh
    // immediately before clicking (same waitThenClick pattern used everywhere else in this file --
    // Facebook's React can replace a just-rendered node's contents within a few hundred ms).
    await humanPause(350, 800);
    const freshShippingLabelControl = SEL.elementByText('Select shipping label') || shippingLabelControl;
    await SEL.realClick(freshShippingLabelControl);
    await humanPause(400, 700); // let the "Change shipping method" modal fully render

    // The modal opens with Package weight collapsed -- its options only render after clicking
    // the "Package weight" combobox row inside it (confirmed live 2026-07-15).
    await waitThenClick(() => SEL.comboByLabel('Package weight'), 'Delivery',
      'Couldn\'t find the Package weight control.', 5000);

    // By this point noConfirmedWeight (checked above) is guaranteed false -- any blank-weight
    // item was already routed into the Local-pickup branch instead of reaching here.
    const weight = ozToLbOz(item.packageWeightOz);

    // 2026-07-18 fix (Patrick live report, Hofnar tin cmrqpqatn005ul0sum3ij77kx + full live DOM
    // investigation): the 6 fixed weight-BUCKET radios (role="radio") genuinely require trusted
    // (isTrusted:true) input -- confirmed by an isolated test (single realClick, then poll
    // aria-checked for 20+ seconds doing nothing else) that never once registered. Two earlier
    // same-day fix attempts (a short retry pause, then a 6s poll) both treated this as a timing
    // problem and were both wrong -- it is not a timing problem, it is a hardened control.
    // chrome.debugger is NOT an option here (Chrome Web Store readiness -- see ADR-084). The
    // real fix, proven end-to-end live this session: Facebook's own "Enter exact weight" link
    // swaps the radio list for two plain text inputs (lb/oz), which -- unlike the radio -- DO
    // accept the standard React-controlled-input trick (setNativeValue, defined above). "Done"
    // and "Update" are both plain div[role="button"] controls, not hardened like the radio, and
    // both work fine with realClick (also confirmed live). Once a listing has been set via exact
    // weight, Facebook remembers that mode and reopening Package weight goes straight to the
    // inputs, skipping the link -- so check for the inputs first and only look for the link if
    // they aren't already up.
    let inputs = SEL.weightExactInputs();
    if (!inputs.lbInput || !inputs.ozInput) {
      await waitThenClick(() => SEL.weightExactLink(), 'Delivery',
        'Couldn\'t find the "Enter exact weight" option -- Facebook\'s Package weight layout may have changed.', 5000);
      inputs = await waitFor(() => {
        const found = SEL.weightExactInputs();
        return (found.lbInput && found.ozInput) ? found : null;
      }, 5000).catch(() => {
        throw hardError('Delivery', 'Clicked "Enter exact weight" but the weight input fields never appeared.');
      });
    }
    inputs.lbInput.focus();
    setNativeValue(inputs.lbInput, String(weight.lb));
    await sleep(150);
    inputs.ozInput.focus();
    setNativeValue(inputs.ozInput, String(weight.oz));
    await sleep(150);

    await waitThenClick(() => SEL.elementByText('Done'), 'Delivery',
      'Couldn\'t find "Done" after entering the exact weight.', 5000);
    await humanPause(400, 800); // let Shipping carrier / Shipping option self-populate

    // The "Change shipping method" modal ([role="dialog"]) commits ASYNCHRONOUSLY: clicking
    // "Update" fires a shipping-rate fetch and Facebook only closes the modal once that request
    // returns (variable delay, sometimes >2.5s -- confirmed live 2026-07-17). A fixed pause
    // raced that fetch and could continue while the modal was still open, stalling the Delivery
    // step. Capture the open dialog, click Update, then POLL (every ~300ms, up to ~8s) for the
    // modal to actually close before continuing. A timeout here is NOT fatal -- the downstream
    // step=offer/audience wait is the real success signal -- so proceed either way afterward.
    const shipModal = document.querySelector('[role="dialog"]');
    await clickButton('Update', 'Delivery');
    if (shipModal) {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && document.body.contains(shipModal) && shipModal.getClientRects().length > 0) {
        await sleep(300);
      }
    }
    await humanPause(300, 600); // small settle once the modal has closed
    T('info', 'fb_delivery_shipping', 'Shipping set with an exact package weight of ' + weight.label + '.', { oz: item.packageWeightOz });
    return { mode: 'shipping', bucket: weight.label };
  }

  // Offer step (2026-07-16, ADR-084): Facebook pre-checks "Allow offers" and pre-fills
  // "Minimum price you'll consider" with the LISTING PRICE, which is INVALID -- FB requires the
  // minimum to be at least 50% of the price AND strictly below it -- so a red inline error shows,
  // Next stays disabled, and the run used to stall here doing nothing. Mirror the item's existing
  // eBay Best Offer settings (item.allowBestOffer / item.bestOfferMinimumAmt -- the same fields
  // eBay already uses; Facebook has no auto-accept equivalent so bestOfferAutoAcceptAmt is ignored)
  // onto FB's Offer step:
  //   - allowBestOffer falsy -> turn FB's "Allow offers" switch OFF (no minimum needed -> valid).
  //   - allowBestOffer true   -> ensure the switch is ON, then set a VALID minimum computed in whole
  //     cents: clamp(bestOfferMinimumAmt, ceil(50% of price), price - $0.01). Use bestOfferMinimumAmt
  //     when it already satisfies FB's rule; otherwise fall back to the 50% floor. If the price is so
  //     low that no valid minimum can exist (e.g. <= $0.01), turn Allow-offers OFF instead.
  // item.price here is the item's real 2-decimal listing price (backend sends Number(price.toFixed(2))), so the
  // clamp is computed against the exact value FB validates. This never throws its own hard error --
  // it leaves the step in a valid state and lets the existing waitForStep('audience') guard below stay
  // the real check (keeps the fail-loud behavior if FB still blocks for some other reason).
  // filledPriceValue is the WHOLE-DOLLAR price actually typed into FB's Price field (see
  // fillItem's price fill below, 2026-09-01 fix) -- the minimum-offer clamp must be computed
  // against that same value, not the raw 2-decimal item.price, or a valid-looking minimum can
  // still be >= FB's own displayed price and get rejected (confirmed live: $2.49 item typed as
  // $2 on FB, offer minimum computed off $2.49 landed at $2.00, which FB then flagged as "must
  // be lower than listing price" since its own field only ever held $2).
  async function configureOfferStep(item, filledPriceValue) {
    const sw = SEL.switchByLabel(LABELS.offerToggle);
    if (!sw) return; // Offer step has no such control for this listing type -- nothing to do

    const priceNum = filledPriceValue != null && isFinite(filledPriceValue) ? filledPriceValue : Number(item.price);
    const wantOffers = item.allowBestOffer === true;

    // Compute a valid minimum (WHOLE DOLLARS) or null when offers should be off / no valid min
    // exists. BUG FIX 2026-09-01 round 2 (Patrick's live observation): the minimum-price input is
    // almost certainly the same whole-dollar-only currency-masked field as Price itself (same bug
    // class already fixed there) -- so the range must be computed and clamped in WHOLE DOLLARS,
    // never cents/decimals, or the field gets sent a decimal string it can't parse and reverts to
    // FB's own bad default (minimum = listing price). For a whole-dollar price, this can mean NO
    // valid whole-dollar minimum exists at all (e.g. price=$1: 50% floor rounds up to $1, which
    // is not strictly below $1) -- in that case offers are turned off for the item, same as any
    // other "no valid minimum" case below. Confirmed price=$2 and $3 DO have a valid whole-dollar
    // minimum ($1 and $2 respectively); only price=$1 has none.
    let minValue = null;
    if (wantOffers && isFinite(priceNum) && priceNum > 0) {
      const lowerWhole = Math.ceil(priceNum * 0.5); // >= 50% of price, whole dollars
      const upperWhole = priceNum - 1;               // strictly below price, whole dollars
      if (lowerWhole <= upperWhole) {
        const raw = item.bestOfferMinimumAmt;
        const desiredWhole = raw != null && isFinite(Number(raw)) ? Math.round(Number(raw)) : null;
        const pick = desiredWhole != null ? desiredWhole : lowerWhole;
        minValue = Math.min(Math.max(pick, lowerWhole), upperWhole);
      }
    }

    T('info', 'fb_offer_decision', minValue == null ? 'Turning offers off for this listing.' : 'Offers on, minimum offer will be $' + minValue + '.', { wantOffers: wantOffers, price: priceNum, bestOfferMinimumAmt: item.bestOfferMinimumAmt == null ? null : item.bestOfferMinimumAmt });
    if (minValue == null) {
      // Turn Allow-offers OFF (covers allowBestOffer=false AND the too-low-price case).
      if (SEL.isSwitchOn(sw)) { await realClick(sw); await sleep(250); }
      return;
    }

    // Ensure Allow-offers is ON, then fill the minimum with a valid value.
    if (!SEL.isSwitchOn(sw)) { await realClick(sw); await sleep(300); }
    let minInput;
    // The minimum input only renders while offers are on -- wait for it, then set it like any other
    // React-controlled text field (setNativeValue) so FB registers the change and clears its error.
    try { minInput = await waitFor(() => SEL.fieldByLabel(LABELS.offerMinimum), 4000); }
    catch (e) { T('warn', 'fb_offer_min_missing', 'Offers are on but the minimum-offer box never appeared, so Facebook\'s default minimum was left in place.'); console.warn('[FAS offer] minimum input never appeared -- leaving FB default.'); return; }
    // BUG FIX 2026-09-01 round 2 (Patrick live report: minimum still showed the LISTING price
    // itself, red, after the whole-dollar price fix above -- e.g. price=$2, min stayed $2 instead
    // of the computed $1). Diagnostics + a verify-and-reset pass, mirroring the same class of "FB
    // silently reverts our set value" bug already fought on Poshmark (ensurePoshmarkPriceHolds):
    // always send a 2-decimal string (a bare "1" may not parse the same as this masked input
    // expects), dispatch blur (FB's own revert/validate logic is commonly blur-triggered, and we
    // never blurred before), then re-read the field and retry once if it didn't hold.
    const minStr = String(minValue); // whole-dollar integer string -- same format as the Price fix above
    console.log('[FAS offer] price=' + priceNum + ' computed minimum=' + minStr + ' bestOfferMinimumAmt(raw)=' + item.bestOfferMinimumAmt);
    for (let attempt = 0; attempt < 2; attempt++) {
      minInput.focus();
      setNativeValue(minInput, minStr);
      minInput.dispatchEvent(new Event('blur', { bubbles: true }));
      await sleep(300);
      const held = String(minInput.value || '').trim();
      console.log('[FAS offer] attempt ' + attempt + ' -- field now reads "' + held + '" (wanted "' + minStr + '")');
      if (held.replace(/[^0-9.]/g, '') === minStr || held.replace(/[^0-9.]/g, '') === String(minValue)) break;
      if (attempt === 0) { T('warn', 'fb_offer_min_retry', 'Facebook did not keep the minimum offer value; retrying once.', { wanted: minStr, field: held }); console.warn('[FAS offer] minimum did not hold -- retrying once.'); }
      else T('warn', 'fb_offer_min_unconfirmed', 'Minimum offer still does not read as expected after a retry.', { wanted: minStr, field: held });
    }
  }

  // Fills item details, then auto-advances through every remaining Facebook step (Delivery,
  // Offer, Groups/Audience) and clicks Publish itself. ADR-084 amendment 2026-07-15 (Patrick's
  // explicit direction, findasale-legal reviewed): stops ONLY on a hard error -- a required
  // field or step-advance button genuinely not found on the page -- not on soft ambiguity like
  // an imperfect category match, which now auto-resolves to Facebook's own top suggestion
  // instead of blocking.
  async function fillItem(item, index, total, autoPublish) {
    overlay('<b>FindA.Sale</b> — filling listing ' + (index + 1) + ' of ' + total + '…');
    T('step', 'Filling in the listing details', 'Typing the title, price and description into Facebook\'s form the way a person would.', { price: item.price, hasDescription: !!(item.descriptionWithBacklink || item.description), photos: (item.photoUrls || []).length });
    // BUG FIX 2026-09-01 (Patrick live report: $2.49 item listed on Facebook as $2, and its
    // Allow-offers minimum then showed red/invalid): Facebook's Price field is the same kind of
    // currency-masked input already fixed on Vinted/Mercari/Grailed/Craigslist/Poshmark -- setting
    // it in one bulk write with a decimal point ("2.49") corrupts it (digits dropped/reflowed).
    // Round to a whole dollar before typing, same proven fix as those five files (see e.g.
    // fas-grailed.js's Price fill and its 2026-08-xx comment for the same root cause).
    const filledPriceValue = item.price != null && isFinite(Number(item.price))
      ? Math.max(1, Math.round(Number(item.price)))
      : null;
    if (filledPriceValue != null && Number(item.price) !== filledPriceValue) T('info', 'fb_price_rounded', 'Facebook\'s price box only takes whole dollars, so $' + item.price + ' is entered as $' + filledPriceValue + '.', { itemPrice: item.price, typed: filledPriceValue });
    const results = {};
    results.title = await fillText(LABELS.title, item.title);
    if (results.title) T('ok', 'Title typed.'); else T('error', 'fb_title_field_missing', 'Facebook\'s Title field was not found.');
    await humanPause(900, 1800);
    results.price = await fillText(LABELS.price, filledPriceValue != null ? String(filledPriceValue) : item.price);
    if (results.price) T('ok', 'Price typed.'); else T('error', 'fb_price_field_missing', 'Facebook\'s Price field was not found.');
    await humanPause(900, 1800);
    results.description = await fillText(LABELS.description, item.descriptionWithBacklink || item.description);
    if (!results.description) T('warn', 'fb_description_field_missing', 'Facebook\'s Description field was not found, so no description was typed (not required to continue).');
    if (!results.title) throw hardError('Item details', 'Couldn\'t find the Title field.');
    if (!results.price) throw hardError('Item details', 'Couldn\'t find the Price field.');
    try { if (self.FAS_QTY) self.FAS_QTY.fillQuantity(item); } catch (e) { T('warn', 'fb_quantity_failed', 'Could not fill the optional Quantity field: ' + ((e && e.message) || e)); /* kits: best-effort Quantity field, never blocks */ }

    T('step', 'Setting the condition', 'Facebook requires a condition ("' + (mapCondition(item.condition) || 'none set') + '") before it lets the listing move on.', { raw: item.condition });
    await humanPause(900, 1800);
    await selectConditionRequired(item.condition); // REQUIRED field: retries + verifies, hard-errors if unset (2026-07-16 flaky-stall fix)
    T('ok', 'Condition set.');
    T('step', 'Choosing the category', 'Facebook requires a category; picking the closest of its own suggestions to "' + (item.category || 'this item') + '".', { category: item.category || null });
    await humanPause(900, 1800);
    const catResult = await selectCategory(item.category); // auto-resolves to FB's top suggestion when ambiguous
    if (catResult.ok) T('ok', 'Category chosen.');
    else T('warn', 'fb_category_guess', 'No confident category match; used Facebook\'s own top suggestion. Worth a glance.', { wanted: item.category || null, suggestions: catResult.suggestions || [] });
    T('step', 'Uploading photos', 'Downloading the item photos from FindA.Sale and handing them to Facebook\'s upload control.', { count: (item.photoUrls || []).length });
    const photosOk = await injectPhotos(item.photoUrls);
    if (photosOk) T('ok', 'Photos handed to Facebook.'); else T('warn', 'fb_photos_not_attached', 'Photos may not have attached; check this listing.');
    // Never publish a listing with photos missing.
    if (!photosOk && autoPublish) throw hardError('Photos', 'Not all of this item\'s photos could be attached, so it was not published.');

    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Filled <b>' + escapeHtml(item.title) + '</b>' +
      (!photosOk ? ' — photos may not have attached' : '') +
      '. Moving through Facebook\'s remaining steps…</div>' +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Listing ' + (index + 1) + ' of ' + total + '</div>');
    await humanPause(500, 1000);

    // Hide-from-friends privacy toggle (S-FB-HIDE-FROM-FRIENDS, 2026-09-18, Patrick's explicit
    // request): default every Facebook Marketplace listing to NOT show up in the organizer's own
    // friends' feeds -- reduces the listing's visibility into the organizer's personal social
    // graph, which matters most for an organizer running the extension on a household/secondary
    // account alongside a restricted primary account (see claude_docs/audits/facebook-
    // marketplace-compliance-audit-2026-09-18.md Section 4(b), correlated-account ban-evasion
    // risk). NOT live-DOM-verified this session -- Patrick's own FB account is Marketplace-
    // restricted, so a real create-listing flow could not be driven live to inspect the control;
    // Patrick described its position directly instead (Item-details/first page, after the "More
    // details" section and the listing-promotion option). Matched via the SAME fuzzy
    // role="switch" fragment-match already proven live for the Offer step's Allow-offers control
    // (SEL.switchByLabel/LABELS.offerToggle) rather than a hardcoded exact label, since Facebook's
    // exact wording is unconfirmed. Deliberately does NOT hard-error if the switch isn't found --
    // unlike configureOfferStep's switch (confirmed to legitimately not exist for some listing
    // types), it's unknown whether this control is universal, so a miss surfaces loudly (console
    // warning + manual-review overlay note below) rather than blocking a real publish on an
    // unverified assumption. NEEDS LIVE CONFIRMATION on a working (non-restricted) Facebook
    // account before this can be trusted -- flagged in this dispatch's handoff.
    let hideFromFriendsOk = true;
    T('step', 'Hiding the listing from your friends', 'Your saved preference keeps new listings out of your friends\' feeds.');
    try {
      const { fasHideFromFriends = true } = await chrome.storage.local.get(['fasHideFromFriends']);
      if (fasHideFromFriends) {
        const friendsSwitch = SEL.switchByLabel(LABELS.hideFromFriendsToggle);
        if (friendsSwitch) {
          if (!SEL.isSwitchOn(friendsSwitch)) { await realClick(friendsSwitch); await sleep(250); }
          if (!SEL.isSwitchOn(friendsSwitch)) {
            hideFromFriendsOk = false;
            T('warn', 'fb_hide_friends_unconfirmed', 'Clicked the Hide from friends switch but it did not register as on.');
            console.warn('[FAS] Hide-from-friends: clicked the switch but it did not register as on -- Facebook may have reverted it.');
          }
        } else {
          hideFromFriendsOk = false;
          T('warn', 'fb_hide_friends_missing', 'No Hide from friends switch found on this form; the listing continues without it.');
          console.warn('[FAS] Hide-from-friends: no matching role="switch" control found on the Item details step -- Facebook\'s layout may differ from what was described, or this listing type may not offer it. Listing will proceed WITHOUT this privacy toggle set.');
        }
      }
    } catch (e) {
      hideFromFriendsOk = false;
      T('warn', 'fb_hide_friends_error', 'Hide from friends could not be set: ' + ((e && e.message) || e));
      console.warn('[FAS] Hide-from-friends: unexpected error while setting the toggle -- ' + (e && e.message || e));
    }

    if (hideFromFriendsOk) T('ok', 'Privacy setting handled.');
    T('step', 'Moving on to Delivery', 'Clicking Next; Facebook only advances if the required fields (title, price, condition, category) are all set.');
    await clickNext('Item details'); // -> Delivery

    // Verify the click actually advanced Facebook's own step (its URL carries ?step=... --
    // confirmed live 2026-07-15) rather than just checking for a "Next" button, which exists
    // on multiple steps and gave a false positive the first live run: Facebook silently blocks
    // Next with an inline "Please select a category" prompt if Category is unset, so the old
    // check was satisfied by the SAME page's own Next button and moved on into a step that
    // never actually loaded.
    await waitForStep('delivery', 10000)
      .catch(() => { throw hardError('Item details', 'Facebook didn\'t move to the Delivery step -- a required field (often Category) may still be unset.'); });
    T('ok', 'Reached the Delivery step.');
    overlay('<b>FindA.Sale</b> — setting shipping for <b>' + escapeHtml(item.title) + '</b>…');
    T('step', 'Setting delivery', 'Choosing shipping with the real package weight, or local pickup when the weight is unknown or pickup-only was chosen.', { weightOz: item.packageWeightOz == null ? null : item.packageWeightOz, shippingOverride: item.shippingOverride || null });
    const deliveryMode = await fillDeliveryStep(item);
    T('ok', 'Delivery set (' + deliveryMode.mode + ').');
    T('step', 'Moving past Delivery', 'Clicking Next to reach the offer or audience step.');
    await clickNext('Delivery'); // -> Offer

    // After Delivery's Next, Facebook lands on EITHER the Offer step OR jumps straight to the
    // Audience/Publish step -- for some listings (e.g. Local-pickup items) FB skips Offer entirely
    // (confirmed live 2026-07-17: a pickup listing went Delivery -> Audience with a publish-ready
    // page, but the old offer-only guard hard-errored on it). Race for whichever ?step=... appears
    // first instead of demanding Offer, so a legitimately skipped Offer step is a success-path, not
    // a false stall.
    let landedStep;
    try {
      landedStep = await waitFor(() => {
        if (location.href.indexOf('step=offer') !== -1) return 'offer';
        if (location.href.indexOf('step=audience') !== -1) return 'audience';
        return null;
      }, 10000);
    } catch (e) {
      // Neither Offer nor Audience appeared -- Facebook STAYED on the Delivery step. That is the
      // real failure, and it keeps its existing actionable hard error. 2026-07-16: on the SHIPPING
      // path FB leaves "Next" present but DISABLED when the estimated payout is negative -- i.e. the
      // shipping label cost exceeds the item price (confirmed live with a $1 item). The pickup path
      // never sets a shipping label, so this only applies when fillDeliveryStep took the shipping
      // branch. Hard-error with an actionable message and STOP -- do not publish and do not silently
      // switch to pickup; whether to mark the item pickup-only or raise its price is the organizer's
      // decision.
      if (deliveryMode.mode === 'shipping') {
        const next = SEL.elementByText('Next');
        if (next && SEL.isDisabled(next)) {
          // 2026-07-18 fix: this used to unconditionally blame "price too low," but that's only
          // ONE possible reason Next can stay disabled here -- and Part 1 above now already
          // catches (with an accurate, specific message) the case where the weight selection
          // itself never registered, so if we reach this point the selection WAS confirmed
          // checked and this really is more likely a genuine negative-payout block. Still
          // softened to acknowledge it could be something else Facebook is flagging, since we
          // haven't independently confirmed the payout math -- only that Next stayed disabled.
          throw hardError('Delivery', 'Facebook\'s Next button stayed disabled after setting the "' + deliveryMode.bucket + '" shipping option. This is usually a negative-payout block (item price too low to cover the shipping cost) -- on FindA.Sale, check "Local pickup only (no shipping)" for this item, or raise its price, then re-list. If the price already covers shipping, check the Facebook tab directly for what\'s blocking Next.');
        }
      }
      throw hardError('Delivery', 'Facebook didn\'t move past the Delivery step.');
    }

    T('ok', 'Facebook moved to the ' + landedStep + ' step.');
    if (landedStep === 'offer') {
      T('step', 'Setting offer rules', 'Facebook rejects a minimum offer below 50% of the price or at/above the price, so the minimum is set to a valid whole-dollar value.');
      console.info('[FAS offer] Offer step present -- configuring offer settings.');
      overlay('<b>FindA.Sale</b> — reviewing offer settings…');
      await humanPause(400, 800);
      await configureOfferStep(item, filledPriceValue); // set a VALID Allow-offers state so FB's Next isn't blocked (2026-07-16)
      await clickNext('Offer'); // -> Audience (groups left unchecked by design, see ADR-084 amendment)
      T('ok', 'Offer rules set.');
    } else {
      T('info', 'fb_offer_step_skipped', 'Facebook skipped the Offer step for this listing, so no offer rules were set.');
      console.info('[FAS offer] Offer step skipped by Facebook (went straight to Audience/Publish) -- skipping offer config.');
    }

    await waitForStep('audience', 10000)
      .catch(() => { throw hardError('Offer', 'Facebook didn\'t move to the Groups/Publish step.'); });
    await waitFor(() => SEL.elementByText('Publish'), 10000)
      .catch(() => { throw hardError('Audience', 'Groups/Publish step loaded but no Publish button was found.'); });

    T('ok', 'Reached the final review step.');
    if (!autoPublish) {
      T('step', 'Paused for your review', 'Automatic publishing is off, so the form is filled and waiting. Click Facebook\'s Publish yourself, then use the FindA.Sale button to continue.');
      T('info', 'fb_paused_for_review', 'Stopped before Publish by choice (autoPublish off).', { photosOk: photosOk, categoryConfident: !!catResult.ok, hideFromFriendsOk: hideFromFriendsOk });
      // Organizer unchecked "Publish automatically" in the popup -- everything up through
      // Groups is still auto-filled (that's just navigation/admin, not the sensitive part),
      // but the actual Publish click is the one irreversible action, so it waits for a human.
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Ready to publish <b>' + escapeHtml(item.title) + '</b>.</div>' +
        '<div style="margin-top:4px;font-size:12px;color:#cfe3d6">Review everything, then click Facebook\'s <b>Publish</b> yourself.</div>' +
        (!catResult.ok ? '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Category: picked Facebook\'s best guess automatically -- worth a glance.</div>' : '') +
        (!photosOk ? '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Photos may not have attached -- check this listing.</div>' : '') +
        (!hideFromFriendsOk ? '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Couldn\'t confirm "Hide from friends" was set -- worth a glance.</div>' : '') +
        btn('fas-next', 'I published — next item ▶', true) + btn('fas-skip', 'Skip this one', false) +
        '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Listing ' + (index + 1) + ' of ' + total + '</div>');
      const nextBtn = document.getElementById('fas-next');
      const skipBtn = document.getElementById('fas-skip');
      // 1.0.90: each button acts once (a double click never advances twice; the worker also checks the item id).
      let manualHandled = false;
      if (nextBtn) nextBtn.onclick = async () => { if (manualHandled) return; manualHandled = true; nextBtn.disabled = true; if (skipBtn) skipBtn.disabled = true; T('info', 'fb_manual_publish_confirmed', 'Organizer confirmed they published this listing by hand.'); await mark(item); T('end', 'Listing confirmed by you; moving to the next item.'); await advanceAuto(item.id); };
      if (skipBtn) skipBtn.onclick = async () => { if (manualHandled) return; manualHandled = true; skipBtn.disabled = true; if (nextBtn) nextBtn.disabled = true; T('warn', 'fb_manual_skip', 'Organizer skipped this listing without publishing it.'); T('end', 'Skipped by you.'); await advanceAuto(item.id); };
      return { catResult, photosOk, autoPublished: false, hideFromFriendsOk };
    }

    overlay('<b>FindA.Sale</b> — publishing <b>' + escapeHtml(item.title) + '</b>…');
    T('step', 'Publishing the listing', 'Clicking Facebook\'s Publish button; this is the one step that makes the listing live.');
    await humanPause(600, 1200);
    if (shippingTermsShown()) throw hardError('Audience', 'Facebook says publishing here agrees to its Shipping Terms. Finish this listing on Facebook yourself if you agree.');
    await confirmFacebookPublish(item); // pause, account and pacing, checked right before the click
    // 1.0.90: publish-attempt marker (like Poshmark's). Written before the click so a reload, a second tab or a restart inside the
    // window never publishes this item again; the worker clears it once the item is recorded listed or the queue moves on.
    try { await chrome.runtime.sendMessage({ type: 'fbPublishAttempt', itemId: item.id }); } catch (e) { /* worker unreachable: the click below is still single */ }
    try { sessionStorage.setItem('fasFbPublishAttempt', JSON.stringify({ itemId: item.id, at: Date.now() })); } catch (e) { /* storage blocked */ }
    await clickButton('Publish', 'Audience');
    T('step', 'Confirming Facebook accepted it', 'Waiting up to 20 seconds for Facebook to leave the create form, which is the signal that the publish worked.');

    // Confirm it actually went through rather than assuming success: the create-flow URL
    // should disappear within a few seconds of a real publish.
    // 2026-08-15 fix (Patrick live report, magazine crosslist -- "Clicked Publish but
    // couldn't confirm it went through"; Patrick manually finished the publish on Facebook's
    // side and the item still showed available to push after reopening): the ORIGINAL fixed
    // 10s window was too tight for Facebook's own post-publish redirect under real-world
    // network/render load -- widened to 20s to cut down on false-timeout hard errors before
    // ever reaching the catch-path fix below. Still fails toward a hard-error stop on a
    // genuine timeout, never toward an automatic false "published" mark -- that half of the
    // original design intent is unchanged; only the window is longer.
    const publishedOk = await waitFor(() => (location.href.indexOf('/marketplace/create/') === -1 ? true : null), 20000)
      .catch(() => false);
    if (!publishedOk) { await reportFacebookBlock(); await stopFacebook('publish_not_accepted'); throw hardError('Publish', 'Clicked Publish but couldn\'t confirm it went through -- check this listing manually.'); }
    // 1.0.90: leaving the create form is not enough on its own. A redirect to a login or checkpoint page (or anywhere outside
    // Marketplace) is not a publish; it stays unconfirmed and the organizer settles it.
    if (onLoginWall() || !/^\/marketplace\//.test(location.pathname || '')) {
      await reportFacebookBlock();
      throw hardError('Publish', 'Clicked Publish, but Facebook went to ' + (location.pathname || 'another page') + ' instead of your listing, so the publish is not confirmed.');
    }

    // ADR-086 prerequisite: capture Facebook's own post-publish URL as remoteListingId. The
    // publishedOk check above already proves location.href moved off the create-flow -- this is
    // that same real URL, stored AS-IS (no parsing/extraction of a numeric id out of it) so it's
    // directly re-navigable later with zero assumptions about Facebook's URL/id format. Manual-
    // publish path (autoPublish===false) never reaches here -- there's no reliable way to know if
    // an organizer clicked Publish themselves, so its remoteListingId stays null (fail-closed,
    // matches ADR-086's own design: an item without a captured remoteListingId is simply not
    // eligible for price-sync later).
    // 1.0.90: only a real listing page URL is a listing reference; anything else is stored as null (never a wrong id).
    let remoteListingId = /^\/marketplace\/item\/\d+/.test(location.pathname || '') ? location.href : null;
    // Leaving the form is not proof. Proof is a listing page address, or an active card for this item on the selling page that
    // is not waiting for review. Without it nothing is recorded as listed; the item stays held for the organizer.
    if (!remoteListingId) {
      const seen = await waitFor(() => {
        if (SEL.fbTitleRejected(item.title)) return 'rejected';
        return SEL.listingCardsByTitle(item.title).some((c) => !SEL.fbCardIsPending(c)) ? 'live' : null;
      }, 30000).catch(() => null);
      // The worker records the rejection (so the item is not offered again) and pauses Facebook.
      if (seen === 'rejected') { try { await chrome.runtime.sendMessage({ type: 'fbListingRejected', itemId: item.id }); } catch (e) { /* worker unreachable */ } throw hardError('Publish', 'Facebook rejected this listing. Facebook is now paused in FindA.Sale.'); }
      if (seen !== 'live') throw hardError('Publish', 'Clicked Publish, but the listing is not showing as live yet, so it is not recorded as listed.');
      remoteListingId = listingUrlFromCard(item.title);
    }
    T('ok', 'Facebook accepted the listing.', { landedOn: location.pathname });

    return { catResult, photosOk, autoPublished: true, remoteListingId, hideFromFriendsOk };
  }

  // The new listing's own address, read from its card on the selling page. Only when exactly one live card has this title
  // and it links to exactly one listing; anything less certain stays unrecorded.
  function listingUrlFromCard(title) {
    const cards = SEL.listingCardsByTitle(title).filter((c) => !SEL.fbCardIsPending(c));
    if (cards.length !== 1 || !SEL.cardListingIds) return null;
    const ids = SEL.cardListingIds(cards[0].cardEl);
    return ids.length === 1 ? 'https://www.facebook.com/marketplace/item/' + ids[0] + '/' : null;
  }

  async function runQueue(item, index, total, autoPublish) {
    try {
      const result = await fillItem(item, index, total, autoPublish);
      if (!result.autoPublished) return; // fillItem already rendered the manual review UI + wired its own buttons

      const { catResult, photosOk, remoteListingId, hideFromFriendsOk } = result;
      T('step', 'Telling FindA.Sale this item is listed', 'Recording the live Facebook listing so the item is not offered for posting again.');
      await mark(item, remoteListingId);
      T('ok', 'FindA.Sale updated.');
      T('end', 'Published "' + (item.title || 'item') + '" on Facebook (' + (index + 1) + ' of ' + total + ')', { photosOk: photosOk, categoryConfident: !!catResult.ok, hideFromFriendsOk: hideFromFriendsOk });
      let note = '';
      if (!catResult.ok) note += '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Category: picked Facebook\'s best guess automatically -- worth a glance.</div>';
      if (!photosOk) note += '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Photos may not have attached -- check this listing.</div>';
      if (!hideFromFriendsOk) note += '<div style="color:#ffcf7a;margin-top:6px;font-size:12px">Couldn\'t confirm "Hide from friends" was set -- worth a glance.</div>';
      overlay('<b>FindA.Sale</b><div style="margin-top:6px">Published <b>' + escapeHtml(item.title) + '</b>.</div>' + note +
        '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Listing ' + (index + 1) + ' of ' + total + '</div>');
      await humanPause(1200, 2000);
      await advanceAuto(item.id);
    } catch (e) {
      if (e && e.fasBreakUntil) { showBatchBreak(e.fasBreakUntil); return; } // not a problem: this item goes in the next batch
      const step = (e && e.fasStep) || 'unknown';
      T('problem', {
        code: 'fb_post_stopped_' + String(step).toLowerCase().replace(/[^a-z0-9]+/g, '_'),
        title: step === 'Publish' ? 'Could not confirm the Facebook listing published' : 'Facebook listing stopped at the ' + step + ' step',
        what: (e && e.message) || 'A part of Facebook\'s form did not look the way the extension expected.',
        why: step === 'Publish'
          ? 'Publish was clicked, but Facebook did not leave the create form in time, so the result is unknown.'
          : 'Facebook\'s form may have changed, a required field may be missing, or Facebook blocked the step. The extension stops instead of guessing so it never posts a wrong listing.',
        next: step === 'Publish'
          ? 'Nothing more will be posted automatically. Check your Facebook selling page; if the listing is live, use the "It published" button in the panel so FindA.Sale stops offering it.'
          : 'Nothing further was published for this item. Check the Facebook tab, fix or finish the listing by hand if you like, then reopen the extension to continue the queue.',
        ctx: { step: step, itemId: item && item.id, position: (index + 1) + '/' + total }
      });
      T('end', 'Stopped at the ' + step + ' step.', { error: (e && e.message) || String(e) });
      // 2026-08-15 fix (Patrick live report -- magazine crosslist stalled on Publish-step
      // confirm, Patrick manually confirmed the listing WAS live on Facebook, but the item kept
      // showing "available to push" after reopening the extension). Root cause: mark() /
      // markListed was only ever called from runQueue's success path (see the try block above)
      // -- NEVER from this catch block -- so any hard error here, including a Publish-step
      // confirm-heuristic timeout AFTER Facebook's own Publish button was actually clicked,
      // silently dropped the outcome with no way for FindA.Sale's DB to ever learn the listing
      // went live. There is still no reconciliation API to independently ask Facebook whether a
      // given listing exists (same gap noted in the original ADR-084 comment above), so this does
      // NOT auto-call mark() on a bare timeout -- that would risk a false "published" mark exactly
      // as the original design intentionally avoided. Instead, ONLY for the Publish step
      // specifically (the one case where we know for certain the Publish click itself succeeded,
      // since clickButton('Publish', ...) above did not throw), surface an explicit organizer
      // action: a button that calls mark() only when the organizer confirms they personally
      // checked Facebook and the listing is really live. All other step failures (title/price/
      // condition/category/delivery/etc.) keep the original Close-only behavior unchanged.
      // Likely already live under an older title: the organizer can say it is a different item; otherwise the queue moves on.
      if (e && e.fasSimilar) { showSimilarListing(item, e.message); return; }
      const isPublishConfirmGap = step === 'Publish';
      overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Stopped on the <b>' + escapeHtml(step) +
        '</b> step: ' + escapeHtml((e && e.message) || 'something didn\'t match.') +
        (isPublishConfirmGap
          ? ' Facebook\'s Publish button was clicked, but FindA.Sale couldn\'t confirm the page moved on. If you checked Facebook and the listing IS live, click below so FindA.Sale stops offering to re-push this item -- otherwise just close this and check it manually.'
          : ' Nothing further was published automatically -- check this listing, then reopen the extension to continue.') +
        '</div>' +
        (isPublishConfirmGap
          ? btn('fas-confirm-published', 'It published -- mark done & continue', true) + btn('fas-skip', 'Not sure / skip', false)
          : btn('fas-skip', 'Close', false)));
      const s = document.getElementById('fas-skip'); if (s) s.onclick = () => bar.remove();
      if (isPublishConfirmGap) {
        const c = document.getElementById('fas-confirm-published');
        // No confirmed remoteListingId exists for this path (the URL-based capture never
        // resolved) -- pass null, same fail-closed convention the manual-publish path (see
        // autoPublish===false above) already uses for "we know it published but not the exact
        // remote URL".
        if (c) c.onclick = async () => { if (c.disabled) return; c.disabled = true; T('info', 'fb_publish_confirmed_by_user', 'Organizer confirmed the listing is live on Facebook.'); await mark(item, null); T('end', 'Marked done by you.'); await advanceAuto(item.id); };
      }
    }
  }

  function showBatchBreak(until) {
    const at = new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    T('end', 'Batch done. The next batch starts about ' + at + '.');
    overlay('<b>FindA.Sale</b><div style="margin-top:6px">Batch done. The next one starts about <b>' + escapeHtml(at) + '</b>. It resumes by itself while Chrome is open.</div>');
  }

  function showSimilarListing(item, message) {
    overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">' + escapeHtml(message) +
      ' It is skipped in 60 seconds.</div>' + btn('fas-similar-diff', 'Different item, list it', false) + btn('fas-similar-skip', 'Skip now', true));
    let settled = false;
    const once = (fn) => async () => { if (settled) return; settled = true; await fn(); };
    const skip = once(async () => { await advanceAuto(item.id); });
    const diff = document.getElementById('fas-similar-diff');
    const now = document.getElementById('fas-similar-skip');
    if (diff) diff.onclick = once(async () => {
      try { await chrome.runtime.sendMessage({ type: 'fbNotSameListing', itemId: item.id }); } catch (e) { /* asked again after the reload */ }
      location.reload();
    });
    if (now) now.onclick = skip;
    setTimeout(skip, 60000);
  }

  async function mark(item, remoteListingId) {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'markListed', itemId: item.id, remoteListingId: remoteListingId || null });
      if (r && r.ok === false) T('warn', 'fb_mark_listed_rejected', 'FindA.Sale did not accept the "listed" update for this item.', { response: r });
      else T('info', 'fb_mark_listed_sent', 'Sent the "listed" update to FindA.Sale.', { itemId: item.id, hasRemoteId: !!remoteListingId, response: r && typeof r === 'object' ? { ok: r.ok, error: r.error } : null });
    } catch (e) { T('error', 'fb_mark_listed_failed', 'Could not tell FindA.Sale this item was listed: ' + ((e && e.message) || e), { itemId: item.id }); }
  }

  let advancing = false;
  async function advanceAuto(itemId) {
    // 1.0.90: one advance per page; the worker also refuses to advance past an item other than itemId.
    if (advancing) return;
    advancing = true;
    overlay('<b>FindA.Sale</b> — loading the next listing…');
    const r = await chrome.runtime.sendMessage({ type: 'advanceQueue', itemId: itemId || null });
    if (r && r.ok && r.breakUntil) { showBatchBreak(r.breakUntil); advancing = false; return; }
    if (r && r.ok && r.item) { T('info', 'fb_queue_advance', 'Moving to the next queued item.', { index: r.index, total: r.total }); location.href = 'https://www.facebook.com/marketplace/create/item'; }
    else { T('info', 'fb_queue_done', 'Queue finished; no more items for Facebook.'); overlay('<b>FindA.Sale</b> — all done. Happy selling!'); setTimeout(() => bar && bar.remove(), 4000); }
  }

  // 1.0.90: settle an unconfirmed Facebook publish from the organizer's live listings. Nothing is filled or published here.
  function showUnconfirmedPublish(item, index, total, attempt) {
    let when = '';
    try { when = new Date(attempt && attempt.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch (e) { when = ''; }
    T('problem', {
      code: 'fb_publish_unconfirmed_hold',
      title: 'Not publishing again: an earlier Publish for this item was not confirmed',
      what: 'Publish was clicked for this item' + (when ? ' at ' + when : '') + ', but the result was never confirmed.',
      why: 'Publishing it again could create a second listing on Facebook.',
      next: 'Open your Facebook listings. If it is there, choose "It is live". If it is not, choose "Not live, fill it again".',
      ctx: { itemId: item && item.id }
    });
    T('end', 'Held for your check (unconfirmed earlier publish).');
    overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Publish was already clicked for <b>' + escapeHtml(item.title) + '</b>' +
      (when ? ' at ' + escapeHtml(when) : '') + ' but never confirmed, so it will not be published again automatically. Check your Facebook listings first.</div>' +
      '<div style="margin-top:6px;font-size:12px"><a href="https://www.facebook.com/marketplace/you/selling" target="_blank" rel="noopener" style="color:#9fe0b4">Open my Facebook listings</a></div>' +
      btn('fas-unconf-live', 'It is live, mark done and continue', true) + btn('fas-unconf-retry', 'Not live, fill it again', false) + btn('fas-unconf-skip', 'Skip this item', false) +
      '<div style="margin-top:8px;font-size:11px;color:#9fb6a8">Listing ' + (index + 1) + ' of ' + total + '</div>');
    let settled = false;
    const once = (fn) => async () => { if (settled) return; settled = true; ['fas-unconf-live', 'fas-unconf-retry', 'fas-unconf-skip'].forEach((id) => { const b = document.getElementById(id); if (b) b.disabled = true; }); await fn(); };
    const live = document.getElementById('fas-unconf-live');
    const retry = document.getElementById('fas-unconf-retry');
    const skip = document.getElementById('fas-unconf-skip');
    if (live) live.onclick = once(async () => { await mark(item, null); await advanceAuto(item.id); });
    if (retry) retry.onclick = once(async () => {
      try { await chrome.runtime.sendMessage({ type: 'fbPublishAttemptResolved', itemId: item.id }); } catch (e) { /* reload re-checks */ }
      try { sessionStorage.removeItem('fasFbPublishAttempt'); } catch (e) { /* storage blocked */ }
      location.reload();
    });
    if (skip) skip.onclick = once(async () => { await advanceAuto(item.id); });
  }

  // Ask the worker right before Publish. A pacing wait is sat out here; anything else stops the queue with nothing published.
  const FAS_PUBLISH_REFUSALS = {
    platform_paused: 'Facebook is paused in FindA.Sale.',
    daily_cap: 'The daily limit for new Facebook listings is reached. Try again tomorrow.',
    already_clicked: 'Publish was already clicked for this item and not confirmed. Check your Facebook listings first.',
    account_unavailable: 'Your Facebook account is flagged as unavailable.',
    item_unavailable: 'This item is no longer for sale on FindA.Sale.',
    item_restricted: 'This item is not allowed on Facebook.',
    already_listed: 'This item is already listed on Facebook.',
    other_browser: 'Another browser is already publishing this item.',
    titles_unread: 'Your Facebook listings have not been read to the end yet, so this could make a second listing. Nothing was published. Try again in an hour.'
  };
  async function confirmFacebookPublish(item) {
    for (;;) {
      let r = null;
      try { r = await chrome.runtime.sendMessage({ type: 'fbConfirmAction', kind: 'publish', itemId: item.id }); } catch (e) { r = null; }
      if (r && r.ok === true) return;
      if (r && r.waitMs > 0) {
        overlay(r.reading ? '<b>FindA.Sale</b> — reading your Facebook listings before publishing, so nothing is listed twice.'
          : '<b>FindA.Sale</b> — waiting ' + Math.ceil(r.waitMs / 1000) + 's before publishing, to keep listings spaced out.');
        await sleep(Math.min(r.waitMs, 20000));
        continue;
      }
      if (r && r.error === 'batch_break') {
        const rest = hardError('Safety check', 'Between batches.');
        rest.fasBreakUntil = r.until;
        throw rest;
      }
      if (r && r.error === 'similar_listing') {
        const err = hardError('Safety check', 'This looks like your live Facebook listing "' + r.liveTitle + '". Publishing could make a second listing.');
        err.fasSimilar = true;
        throw err;
      }
      throw hardError('Safety check', FAS_PUBLISH_REFUSALS[r && r.error] || 'FindA.Sale could not confirm it is safe to publish.');
    }
  }
  // A rejection stops everything on Facebook until the organizer unpauses it.
  async function stopFacebook(reason) {
    try { await chrome.runtime.sendMessage({ type: 'fbStop', reason: reason }); } catch (e) { /* worker unreachable */ }
  }
  // A checkpoint or restriction after Publish pauses Facebook.
  async function reportFacebookBlock() {
    let reason = null;
    try {
      if (/^\/(checkpoint|disabled|accountquality)(\/|$)/i.test(location.pathname || '')) reason = 'checkpoint';
      else {
        const t = String((document.body && document.body.innerText) || '').slice(0, 30000).replace(/[\u2018\u2019\u02bc]/g, "'").replace(/\s+/g, ' ').toLowerCase();
        const hit = ["you can't use marketplace", "you can't buy or sell on facebook", "marketplace isn't available to you", "marketplace is not available to you",
          "you're restricted from buying and selling", "your account has been disabled", "your account has been suspended", "we suspended your account",
          'suspect automated behavior', 'goes against our commerce policies', 'violates our commerce policies'].find((p) => t.indexOf(p) !== -1);
        if (hit) reason = 'marketplace_unavailable: ' + hit;
      }
    } catch (e) { reason = null; }
    if (reason) { try { await chrome.runtime.sendMessage({ type: 'facebookAccountUnavailable', reason: reason }); } catch (e) { /* worker unreachable */ } }
  }

  function escapeHtml(s) { return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  async function start() {
    let q;
    try { q = await chrome.runtime.sendMessage({ type: 'getQueueItem' }); } catch (e) { return; }
    if (q && q.ok && q.breakUntil) { showBatchBreak(q.breakUntil); return; }
    if (!q || !q.ok || !q.item) return; // nothing queued -- stay silent
    T('begin', { platform: 'FACEBOOK', flow: 'post', item: { id: q.item.id, title: q.item.title }, itemPos: (q.index + 1) + ' of ' + q.total });
    T('step', 'Checking Facebook\'s selling rules', 'Making sure this item is allowed on Facebook Marketplace before touching the form.', { category: q.item.category || null });
    // Facebook Commerce Policy gate (coins/currency AND weapons/ammunition/explosives as of
    // S-FB-WEAPON-COIN-FIX-2026-09-03) -- see facebookRestrictionReason above. Defense-in-depth:
    // skip straight to the next queued item rather than filling out Facebook's form for it. This
    // item is NOT marked listed (mark() is never called), so it stays available to push on
    // eBay/other channels.
    const fbReason = facebookRestrictionReason(q.item.category, q.item.title);
    if (fbReason) {
      console.warn('[FAS] skipping Facebook listing (Commerce Policy):', q.item.id, q.item.title, fbReason);
      T('problem', {
        code: 'fb_post_policy_skip',
        title: 'Item skipped: not allowed on Facebook',
        what: 'This item was skipped and nothing was entered on Facebook.',
        why: fbReason,
        next: 'It stays available for other channels. The extension continues with the next queued item.',
        ctx: { itemId: q.item.id }
      });
      T('end', 'Skipped (Facebook policy).');
      overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Skipped <b>' + escapeHtml(q.item.title || 'this item') + '</b> -- ' + escapeHtml(fbReason) + '</div>');
      await humanPause(1200, 1800);
      await sleep(2500); // keep the explanation readable before moving on
      await advanceAuto(q.item.id);
      return;
    }
    T('ok', 'Item is allowed on Facebook.');
    // 1.0.90: Publish was already clicked for this item and never confirmed (the worker's publish-attempt marker). Do not fill or
    // publish it again; the organizer settles it from the live listings.
    if (q.publishAttempt) { showUnconfirmedPublish(q.item, q.index, q.total, q.publishAttempt); return; }
    try {
      T('step', 'Opening Facebook\'s listing form', 'Waiting for the "Item for sale" form to load so the fields can be filled.');
      await waitFor(() => SEL.fieldByLabel(LABELS.title), 15000);
      T('ok', 'Listing form is ready.');
      await sleep(400);
      await runQueue(q.item, q.index, q.total, q.autoPublish !== false);
    } catch (e) {
      const wall = onLoginWall();
      if (wall) { try { await chrome.runtime.sendMessage({ type: 'facebookAccountUnavailable', reason: 'login_wall' }); } catch (e2) { /* worker unreachable */ } }
      T('problem', {
        code: wall ? 'fb_post_login_wall' : 'fb_post_form_missing',
        title: wall ? 'Facebook needs you to log in or verify your account' : 'Facebook\'s listing form did not load',
        what: wall ? 'Facebook showed a login or security check page instead of the listing form.' : 'The Title box on Facebook\'s "Item for sale" form was not found after 15 seconds.',
        why: wall ? 'You may be logged out, or Facebook is asking for a checkpoint. The extension never tries to get past those.' : 'You may not be on the "Item for sale" create screen, the page loaded slowly, or Facebook changed its layout.',
        next: 'Nothing was posted. ' + (wall ? 'Log in or finish the check in this tab, then reopen the extension to continue.' : 'Open Marketplace > Create new listing > Item for sale, then reopen the extension.')
      });
      T('end', wall ? 'Stopped: Facebook login/checkpoint.' : 'Stopped: listing form not found.');
      overlay('<b>FindA.Sale</b><div style="color:#ffcf7a;margin-top:6px;font-size:12px">Couldn\'t find Facebook\'s listing form. Make sure you\'re on the "Item for sale" create screen, then reopen the extension.</div>' + btn('fas-skip', 'Close', false));
      const s = document.getElementById('fas-skip'); if (s) s.onclick = () => bar.remove();
    }
  }

  start();
})();
