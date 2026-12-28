/* FindA.Sale extension popup — lists the organizer's items and starts the queue. */
const CFG = self.FAS_CONFIG;
const $ = (id) => document.getElementById(id);
let ITEMS = [];
let ORGANIZER = null;
const selected = new Set();
// 1.0.90: true from the first List click until the window closes, so a double click never starts two queues (two tabs, two posts).
let queueStarting = false;
// 1.0.90: ids rendered by the last render() pass. Selection is kept to these, so an item hidden by a filter, a search or a
// channel switch is never queued without being seen.
let renderedIds = new Set();
// (2026-08-30, S-EXT-SELECT-ALL) IDs of the currently-rendered, currently-selectable rows --
// recomputed every render() pass. "Selectable" excludes fbBlocked coin/currency items (row()
// never gives those a checkbox at all -- see fbBlocked in row()). Select All operates on exactly
// this set so it never tries to select something that isn't actually checkable on screen.
let visibleSelectableIds = [];
// 1.0.77/1.0.78: what the Vinted content script found already LIVE on Vinted (fas-vinted.js duplicate guard,
// fasVintedPresent). Read from chrome.storage.local when the popup opens. 1.0.78: drafts are no longer marked or blocked.
let VINTED_PRESENT = {};
// (2026-09-03, S-EXT-ITEM-SEARCH -- Patrick-reported live: "hard to find things when you have
// more than a few items to list") Free-text filter applied in render() against title + category
// before grouping. Lives outside #list so it survives render()'s full innerHTML rebuild.
let searchQuery = '';

// (#596 Guild/XP Toolbar Tie-In) Canonical rank emoji/labels + XP floors, mirrored from
// packages/frontend/pages/shopper/guild-primer.tsx (RANK_THRESHOLDS) and
// packages/backend/src/services/xpService.ts (RANK_THRESHOLDS) -- these are stable public
// constants already shown on the finda.sale guild-primer page, not invented here. Kept as a
// small local map so the popup can render a "X / Y XP to next rank" bar without needing a new
// backend field (GET /api/xp/profile already returns nextRankXp but not the current-rank floor).
const GUILD_RANK_META = {
  INITIATE: { emoji: '\ud83e\udded', label: 'Initiate', floor: 0 },
  SCOUT: { emoji: '\ud83d\udd0d', label: 'Scout', floor: 500 },
  RANGER: { emoji: '\ud83c\udfaf', label: 'Ranger', floor: 2000 },
  SAGE: { emoji: '\u2728', label: 'Sage', floor: 5000 },
  GRANDMASTER: { emoji: '\ud83d\udc51', label: 'Grandmaster', floor: 12000 },
};

// Per-marketplace category eligibility (S-EXT-BATCH-2026-08-19) -- maps popup.js's lowercase
// channel value to the uppercase key used in getExtensionItems' `eligibility` object
// (extensionController.ts, marketplaceEligibilityRules.ts). Only channels with a real rule in
// that registry appear here; facebook is intentionally still absent (keeps its own dedicated
// facebookRestricted/-Reason handling in row() below, for backward-compat with existing code
// there -- not because it lacks a rule).
// craigslist/gumtree_au ADDED S-CROSS-MARKETPLACE-AUDIT-2026-09-03 -- both previously had NO
// eligibility rule in the registry at all (a real gap: fas-craigslist.js auto-publishes by
// default), so they were correctly absent from this map before. Now that both have real rules
// (marketplaceEligibilityRules.ts), they belong here so "Show all items" / the disabled-checkbox
// badge work the same way they already do for Poshmark/Mercari/Vinted/Grailed.
const PLATFORM_ELIGIBILITY_KEY = {
  poshmark: 'POSHMARK', mercari: 'MERCARI', vinted: 'VINTED', grailed: 'GRAILED',
  craigslist: 'CRAIGSLIST', gumtree_au: 'GUMTREE_AU',
};

// Background.js's per-platform queue storage keys (setXQueue/getXQueueItem/advanceXQueue), used
// by checkResumeableQueue() below to detect an in-progress run and offer to resume it instead of
// silently showing the full, un-filtered item picker again -- see that function's own comment.
const QUEUE_STORAGE_KEYS = {
  // 2026-08-30 addition (Patrick live report -- ran into Craigslist's own rate-limit page mid-run,
  // "for some reason facebook and craigslist don't seem to have the same reopen that tab button
  // that the other marketplaces do"): facebook/craigslist/gumtree_au were never added here when
  // checkResumeableQueue() below was first built for the 4 newer platforms (S-EXT-BATCH-2026-08-19)
  // -- it's already called for every channel including these three (see onChannelChange), it just
  // silently no-ops for them (`if (!cfg) { banner.hidden = true; return; }`) since they had no entry.
  // All 3 queue/index storage keys and post-URL constants already exist and are already used
  // elsewhere in this exact way (background.js's own advanceQueue/advanceCraigslistQueue/
  // advanceGumtreeAuQueue handlers, config.js's FB_CREATE_URL/CL_POST_URL/GT_POST_URL) -- this is
  // purely wiring the existing data into the existing banner, no new mechanism.
  facebook: { queue: 'fasQueue', index: 'fasIndex', postUrlKey: 'FB_CREATE_URL', label: 'Facebook Marketplace' },
  craigslist: { queue: 'fasCraigslistQueue', index: 'fasCraigslistIndex', postUrlKey: 'CL_POST_URL', label: 'Craigslist' },
  gumtree_au: { queue: 'fasGumtreeAuQueue', index: 'fasGumtreeAuIndex', postUrlKey: 'GT_POST_URL', label: 'Gumtree Australia' },
  poshmark: { queue: 'fasPoshmarkQueue', index: 'fasPoshmarkIndex', postUrlKey: 'POSH_POST_URL', label: 'Poshmark' },
  mercari: { queue: 'fasMercariQueue', index: 'fasMercariIndex', postUrlKey: 'MERC_POST_URL', label: 'Mercari' },
  vinted: { queue: 'fasVintedQueue', index: 'fasVintedIndex', postUrlKey: 'VINTED_POST_URL', label: 'Vinted' },
  grailed: { queue: 'fasGrailedQueue', index: 'fasGrailedIndex', postUrlKey: 'GRAILED_POST_URL', label: 'Grailed' },
};

function send(msg) { return new Promise((res) => chrome.runtime.sendMessage(msg, res)); }

function setStatus(html) { const s = $('status'); s.hidden = false; s.innerHTML = html; }

// S-EXT-FB-ACCOUNT-UNAVAILABLE (2026-09-23): background.js pauses every Facebook attempt once it
// sees a suspended / checkpointed / logged-out account (fasPlatformUnavailable in storage). Shown
// before anything else loads so the organizer sees it even when signed out of FindA.Sale.
const FB_UNAVAILABLE_TEXT = 'Facebook is paused after a login or account check. Remove sold Facebook listings by hand for now.';
let fbAccountUnavailable = null;
async function renderFacebookAccountBanner() {
  const el = $('fbUnavailableBanner');
  if (!el) return;
  const r = await send({ type: 'getPlatformAccountState' });
  fbAccountUnavailable = (r && r.ok && r.unavailable && r.unavailable.FACEBOOK) || null;
  if (!fbAccountUnavailable) { el.hidden = true; el.innerHTML = ''; return; }
  const since = fbAccountUnavailable.since ? new Date(fbAccountUnavailable.since).toLocaleString() : 'recently';
  el.innerHTML = '<div><b>' + esc(FB_UNAVAILABLE_TEXT) + '</b></div>' +
    '<div class="dim">Paused since ' + esc(since) + '. Check your account on Facebook, then un-pause Facebook below.</div>';
  el.hidden = false;
}

// Per-marketplace pause (2026-09-30). The list is owned by background.js (server-backed, cached);
// the popup only reads it and asks the worker to save a new one. Channel values here are lowercase
// ('gumtree_au'), the pause list uses the server's uppercase names ('GUMTREE_AU').
const PAUSE_CHANNELS = [
  ['FACEBOOK', 'Facebook Marketplace'], ['CRAIGSLIST', 'Craigslist'], ['POSHMARK', 'Poshmark'],
  ['MERCARI', 'Mercari'], ['VINTED', 'Vinted'], ['GRAILED', 'Grailed'], ['GUMTREE_AU', 'Gumtree Australia'],
];
let pausedPlatforms = [];
function isChannelPaused(ch) { return pausedPlatforms.indexOf(String(ch || '').toUpperCase()) !== -1; }
// Marks paused channels in the "Post to" select (disabled, labelled) and moves off a paused selection.
function applyPausedToChannelSelect() {
  const sel = $('channel');
  if (!sel) return;
  for (const opt of sel.options) {
    const base = opt.getAttribute('data-label') || opt.textContent;
    if (!opt.getAttribute('data-label')) opt.setAttribute('data-label', base);
    const paused = isChannelPaused(opt.value);
    opt.textContent = paused ? base + ' (paused)' : base;
    if (paused) { opt.disabled = true; opt.title = 'Paused in your extension settings. Items will not be listed here until you resume.'; }
    else if (opt.value !== 'nextdoor' && opt.value !== 'gumtree_au') { opt.disabled = false; opt.title = ''; }
  }
  if (isChannelPaused(sel.value)) {
    const firstOk = Array.prototype.find.call(sel.options, (o) => !o.disabled);
    if (firstOk) { sel.value = firstOk.value; if (typeof onChannelChange === 'function') onChannelChange(); }
  }
}
async function loadPausedMarketplaces() {
  const box = $('pauseList');
  if (!box) return;
  const r = await send({ type: 'getPausedMarketplaces' });
  pausedPlatforms = (r && r.ok && Array.isArray(r.paused)) ? r.paused : [];
  box.innerHTML = PAUSE_CHANNELS.map((c) =>
    '<label class="chk"><input type="checkbox" data-pause="' + c[0] + '"' + (pausedPlatforms.indexOf(c[0]) !== -1 ? ' checked' : '') + '> ' + esc(c[1]) + '</label>'
  ).join('');
  box.onchange = async () => {
    const next = Array.prototype.map.call(box.querySelectorAll('input[data-pause]:checked'), (el) => el.getAttribute('data-pause'));
    $('pauseResult').textContent = 'Saving\u2026';
    const res = await send({ type: 'setPausedMarketplaces', paused: next });
    pausedPlatforms = (res && res.ok && Array.isArray(res.paused)) ? res.paused : next;
    $('pauseResult').textContent = res && res.ok && res.synced === false
      ? 'Saved on this device. It will sync to FindA.Sale when the connection is back.'
      : 'Saved.';
    applyPausedToChannelSelect();
    updateCount();
  };
  applyPausedToChannelSelect();
}

async function load() {
  renderFacebookAccountBanner(); // fire-and-forget, never blocks the item list
  setStatus('Loading your FindA.Sale inventory…');
  const r = await send({ type: 'getItems' });
  if (!r) { setStatus('Something went wrong. Please reopen the extension.'); return; }
  if (r.status === 401 || r.error === 'not_signed_in') {
    setStatus('Please <button class="link" id="signin">sign in to finda.sale</button> first, then reopen this.');
    $('signin').onclick = () => chrome.tabs.create({ url: 'https://finda.sale/login' });
    return;
  }
  loadGuildXp(); // fire-and-forget, best-effort -- auth already confirmed by getItems above; never blocks the item list
  if (!r.ok) { setStatus('Couldn\'t load your items: ' + (r.error || 'unknown error') + '.'); return; }
  ITEMS = (r.data && r.data.items) || [];
  ORGANIZER = (r.data && r.data.organizer) || null;
  if (!ITEMS.length) { setStatus('No items found. Add items to a sale on FindA.Sale, then come back.'); return; }
  $('status').hidden = true;
  $('controls').hidden = false;
  $('footer').hidden = false;
  const searchRow = $('searchRow');
  if (searchRow) searchRow.hidden = false;
  const searchInput = $('itemSearch');
  if (searchInput) searchInput.oninput = () => { searchQuery = searchInput.value.trim().toLowerCase(); render(); };
  $('hideListed').onchange = render;
  $('showAllItems').onchange = render;
  $('showPickupOnly').onchange = render;
  $('showOneOffKits').onchange = render;
  $('listBtn').onclick = startQueue;
  $('channel').onchange = onChannelChange;
  // (2026-08-30, S-EXT-SELECT-ALL, Patrick-directed -- "should we have a select all items")
  // Toggles between selecting every currently-visible+selectable row and clearing the whole
  // selection -- render() keeps its label ("Select all" / "Deselect all") and visibleSelectableIds
  // in sync with what's actually on screen and what's currently selected.
  $('selectAllBtn').onclick = () => {
    const allSelected = visibleSelectableIds.length > 0 && visibleSelectableIds.every((id) => selected.has(id));
    if (allSelected) {
      visibleSelectableIds.forEach((id) => selected.delete(id));
    } else {
      visibleSelectableIds.forEach((id) => selected.add(id));
    }
    render();
  };
  onChannelChange();
  await loadAutoRemoveMode();
  await loadAutoRenewSetting();
  await loadHideFromFriendsSetting();
  await loadFbShipTermsSetting();
  await loadPausedMarketplaces();
  await loadVintedPresence();
  render();
}

// "When an item sells elsewhere" setting (ADR-084 amendment 2026-07-15, Part C) -- stored
// directly via chrome.storage.local (popup pages have direct access, no message roundtrip
// needed) since it's a standing preference, not a per-queue-run flag like autoPublish.
async function loadAutoRemoveMode() {
  const { fasAutoRemoveMode = 'silent' } = await chrome.storage.local.get(['fasAutoRemoveMode']);
  $('autoRemoveMode').value = fasAutoRemoveMode;
  $('autoRemoveMode').onchange = async () => {
    await chrome.storage.local.set({ fasAutoRemoveMode: $('autoRemoveMode').value });
    // Tell the worker the mode changed so it (re)ensures the alarm AND polls immediately --
    // switching to "Remove automatically" should act now, not on the next 20-min alarm.
    await send({ type: 'removalModeChanged' });
    await renderRemovalDiag();
  };
  await send({ type: 'refreshRemovalAlarm' }); // re-assert the alarm in case the worker never woke since install
  await renderRemovalDiag();
  await loadEditSync();
  const resyncBtn = $('resyncListingsBtn');
  if (resyncBtn) {
    resyncBtn.onclick = async () => {
      resyncBtn.disabled = true;
      $('resyncListingsResult').textContent = 'Checking every listing FindA.Sale thinks is still live\u2026';
      const res = await send({ type: 'resyncListings' });
      resyncBtn.disabled = false;
      const outcome = (res && res.outcome) || 'no response';
      $('resyncListingsResult').textContent = outcome === 'off'
        ? 'Turn "Keep listings in sync" on first.'
        : String(outcome).indexOf('error:') === 0
          ? 'Could not resync (' + outcome + ').'
          : 'Resync started. Listings that are already gone will be marked removed as each marketplace is checked; anything else is removed normally.';
      await renderRemovalDiag();
    };
  }
}

// (2026-07-21) Surfaces the alarm-fire instrumentation added in background.js so "is the
// automatic 20-min check actually running" is visible right here instead of requiring the
// service worker's DevTools console. Shows the alarm-driven check separately from this popup's
// own manual/opportunistic trigger so "it only works when I open the extension" is diagnosable
// at a glance, not guessed at.
function timeAgo(ts) {
  if (!ts) return 'never';
  const mins = Math.round((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins === 1) return '1 min ago';
  if (mins < 60) return mins + ' min ago';
  const hrs = Math.round(mins / 60);
  return hrs === 1 ? '1 hour ago' : hrs + ' hours ago';
}

// 2026-10-13: automatic price/quantity apply -- status line, log, "Sync now", and copyable edit diagnostics (the page's form
// field names / button texts / recent network URLs captured by fas-edit-engine.js, so selectors can be tightened from real data).
const FAS_EDIT_LABELS = { FACEBOOK: 'Facebook', CRAIGSLIST: 'Craigslist', GUMTREE_AU: 'Gumtree', POSHMARK: 'Poshmark', MERCARI: 'Mercari', GRAILED: 'Grailed' };
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* fall through */ }
  try {
    const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok;
  } catch (e) { return false; }
}
async function renderEditSync() {
  const box = $('editSyncLog');
  if (!box) return;
  const st = await chrome.storage.local.get(['fasEditLog', 'fasEditLastRun', 'fasEditState', 'fasLastEditPumpOutcome', 'fasLastEditPumpAt', 'fasAutoRemoveMode']);
  const log = (st.fasEditLog || []).slice(-14).reverse();
  const state = st.fasEditState || {};
  const waiting = Object.keys(state.items || {}).length;
  const backoffs = Object.keys(state.platformBackoff || {}).filter((p) => state.platformBackoff[p].until > Date.now()).map((p) => FAS_EDIT_LABELS[p] || p);
  const mode = st.fasAutoRemoveMode || 'silent';
  const last = st.fasEditLastRun;
  $('editSyncStatus').textContent = (mode === 'silent' ? 'Automatic: on.' : mode === 'notify' ? 'Reminders only (choose "Update & remove automatically" above to apply changes for you).' : 'Off.') +
    ' Last run: ' + (last ? timeAgo(last.at) + ' (' + (FAS_EDIT_LABELS[last.platform] || last.platform) + ': ' + last.applied + ' updated, ' + last.failed + ' failed' + (last.stopped ? ', stopped: ' + last.stopped : '') + ')' : 'never') +
    (waiting ? ' \u00b7 ' + waiting + ' retrying' : '') + (backoffs.length ? ' \u00b7 paused after a block: ' + backoffs.join(', ') : '');
  box.innerHTML = log.length ? log.map((l) => '<div class="row ' + esc(l.level) + '">' + esc(timeAgo(l.t)) + ' \u00b7 ' + esc(FAS_EDIT_LABELS[l.platform] || l.platform) + (l.title ? ' \u00b7 ' + esc(l.title) : '') + ' \u00b7 ' + esc(l.code) + ': ' + esc(l.msg) + (l.step ? ' [' + esc(l.step) + (l.selector ? ' @ ' + esc(l.selector) : '') + ']' : '') + '</div>').join('') : '<div class="dim">No price or stock updates yet.</div>';
}
async function loadEditSync() {
  if (!$('editSyncLog')) return;
  $('editSyncNowBtn').onclick = async () => {
    $('editSyncNowBtn').disabled = true; $('editSyncResult').textContent = 'Checking for price and stock changes\u2026';
    const r = await send({ type: 'fasEditRunNow' });
    $('editSyncNowBtn').disabled = false;
    $('editSyncResult').textContent = r && r.ok ? 'Started (' + String(r.facebook) + '; ' + String(r.others) + '). Results appear below.' : 'Could not start.';
    setTimeout(renderEditSync, 4000);
    await renderEditSync();
  };
  $('editLogCopyBtn').onclick = async () => {
    const { fasEditLog = [] } = await chrome.storage.local.get(['fasEditLog']);
    $('editSyncResult').textContent = (await copyText(JSON.stringify(fasEditLog, null, 1))) ? 'Log copied.' : 'Copy failed.';
  };
  $('editDiagCopyBtn').onclick = async () => {
    const { fasEditDiag = {} } = await chrome.storage.local.get(['fasEditDiag']);
    $('editSyncResult').textContent = (await copyText(JSON.stringify(fasEditDiag, null, 1))) ? 'Edit diagnostics copied (form fields, button texts, network URLs per marketplace).' : 'Copy failed.';
  };
  $('editLogClearBtn').onclick = async () => {
    await chrome.storage.local.remove(['fasEditLog', 'fasEditDiag', 'fasTrace']);
    $('editSyncResult').textContent = 'Cleared.'; await renderEditSync();
  };
  const traceRecs = async () => { const { fasTrace = [] } = await chrome.storage.local.get(['fasTrace']); return fasTrace; };
  $('traceViewBtn').onclick = async () => {
    const box = $('traceLog');
    if (!box.hidden) { box.hidden = true; return; }
    const recs = (await traceRecs()).slice(-80).reverse();
    box.innerHTML = recs.length ? recs.map((r) => '<div class="row ' + esc(r.lvl === 'error' ? 'error' : r.lvl === 'warn' ? 'warn' : '') + '">' + esc(timeAgo(r.t)) + ' \u00b7 ' + esc(r.plat || '') + (r.item ? ' \u00b7 ' + esc(r.item) : '') + ' \u00b7 ' + esc(r.code || r.lvl) + ': ' + esc(r.msg) + (r.step ? ' [' + esc(r.step) + ']' : '') + '</div>').join('') : '<div class="dim">No activity recorded yet.</div>';
    box.hidden = false;
  };
  $('traceCopyBtn').onclick = async () => {
    const recs = (await traceRecs()).slice(-250);
    const ver = chrome.runtime.getManifest().version;
    $('editSyncResult').textContent = (await copyText(JSON.stringify({ version: ver, when: new Date().toISOString(), records: recs }, null, 1))) ? 'Activity log copied (last ' + recs.length + ' steps).' : 'Copy failed.';
  };
  await renderEditSync();
}

async function renderRemovalDiag() {
  const el = $('removalDiag');
  if (!el) return;
  const st = await chrome.storage.local.get([
    'fasLastAlarmFiredAt', 'fasLastAlarmRemovalOutcome',
    'fasLastManualCheckAt', 'fasLastManualRemovalOutcome'
  ]);
  const alarmPart = 'Automatic (~20-min) check: ' + timeAgo(st.fasLastAlarmFiredAt) +
    (st.fasLastAlarmRemovalOutcome ? ' (' + st.fasLastAlarmRemovalOutcome + ')' : '');
  const manualPart = 'Last opened/refocused check: ' + timeAgo(st.fasLastManualCheckAt) +
    (st.fasLastManualRemovalOutcome ? ' (' + st.fasLastManualRemovalOutcome + ')' : '');
  el.textContent = alarmPart + ' \u00b7 ' + manualPart;
}

// ADR-100 (2026-08-06/07): "Automatically renew expiring listings" setting -- same
// chrome.storage.local standing-preference mechanism as fasAutoRemoveMode above (not a new
// settings mechanism, per ADR-100 §8's explicit instruction to mirror the existing pattern).
// On by default as of 2026-08-09 (Patrick: "renews should be automated not nudged") --
// organizer can still opt out. fasAutoRenew defaults true here AND in background.js's
// checkRenewals -- both defaults must agree, since either read site could run first
// depending on alarm timing.
async function loadAutoRenewSetting() {
  const el = $('autoRenew');
  if (!el) return;
  const { fasAutoRenew = true } = await chrome.storage.local.get(['fasAutoRenew']);
  el.checked = fasAutoRenew;
  el.onchange = async () => {
    await chrome.storage.local.set({ fasAutoRenew: el.checked });
    await send({ type: 'renewModeChanged' });
  };
}

// S-FB-HIDE-FROM-FRIENDS (2026-09-18, Patrick's explicit request): "Hide Facebook listings from
// friends" standing preference -- same chrome.storage.local mechanism as fasAutoRenew above, on
// by default (Patrick: default to NOT showing listings to friends). Facebook-only in effect (no
// other channel has a "friends" concept), but shown regardless of the currently-selected channel
// in the popup, same as fasAutoRenew's own cross-channel-but-conditionally-relevant pattern.
// Read directly by fas-content.js at fill-time -- no background.js alarm/message plumbing needed
// here, unlike fasAutoRenew, since this isn't tied to a background-scheduled check.
// "Publish automatically" is remembered per marketplace: the auto queue only opens and works its own tab while it is on.
const AUTOPUBLISH_KEYS = { facebook: 'fasAutoPublish', craigslist: 'fasCraigslistAutoPublish', poshmark: 'fasPoshmarkAutoPublish', grailed: 'fasGrailedAutoPublish' };
async function loadAutoPublishSetting(channel) {
  const el = $('autoPublish');
  const key = AUTOPUBLISH_KEYS[channel];
  if (!el || !key) return;
  el.checked = (await chrome.storage.local.get([key]))[key] !== false;
  el.onchange = async () => { await chrome.storage.local.set({ [key]: el.checked }); };
}

async function loadHideFromFriendsSetting() {
  const el = $('hideFromFriends');
  if (!el) return;
  const { fasHideFromFriends = true } = await chrome.storage.local.get(['fasHideFromFriends']);
  el.checked = fasHideFromFriends;
  el.onchange = async () => {
    await chrome.storage.local.set({ fasHideFromFriends: el.checked });
  };
}

// 1.0.112: agreeing to Facebook's Shipping Terms is the organizer's own act, so this is off until they tick it, and only an explicit true counts.
async function loadFbShipTermsSetting() {
  const el = $('fbShipTermsOnEdits');
  if (!el) return;
  const st = await chrome.storage.local.get(['fasFbShipTermsOnEdits', 'fasEditState']);
  el.checked = st.fasFbShipTermsOnEdits === true;
  const items = (st.fasEditState && st.fasEditState.items) || {};
  const waiting = Object.keys(items).filter((k) => items[k] && items[k].termsWait).length;
  const say = (t) => { $('fbShipTermsStatus').textContent = t; $('fbShipTermsStatus').hidden = !t; };
  say(waiting ? waiting + (waiting === 1 ? ' price change is' : ' price changes are') + ' waiting on this.' : '');
  el.onchange = async () => {
    await chrome.storage.local.set({ fasFbShipTermsOnEdits: el.checked, fasFbShipTermsOnEditsAt: new Date().toISOString() });
    const r = await send({ type: 'fbShipTermsOnEditsChanged' });
    say(!el.checked ? 'Off. Price changes stop at Facebook\'s Shipping Terms.' : r && r.waiting ? 'On. Trying ' + r.waiting + (r.waiting === 1 ? ' waiting price change' : ' waiting price changes') + ' now.' : 'On.');
  };
}

function currentChannel() { const el = $('channel'); return el ? el.value : 'facebook'; }

// (2026-08-08 fix) marketplaceListed on each item used to be a single any-platform flag --
// posting to Facebook made an item show LISTED (and get hidden by "Hide items already listed")
// even on the Craigslist channel, and vice versa. The backend now returns
// marketplaceListedFacebook / marketplaceListedCraigslist separately (extensionController.ts);
// this reads whichever one matches the currently-selected channel.
function currentListedFlag(it) {
  const ch = currentChannel();
  if (ch === 'craigslist') return it.marketplaceListedCraigslist === true;
  if (ch === 'gumtree_au') return it.marketplaceListedGumtreeAu === true;
  // 2026-08-18 dispatch: Poshmark/Mercari/Vinted/Grailed. RESOLVED 2026-08-22
  // (S-EXT-POSHMARK-LISTED-BADGE, Patrick live report -- "tracksuit doesn't show as already
  // listed"): extensionController.ts's `shaped` response now includes marketplaceListedPoshmark/
  // -Mercari/-Vinted/-Grailed (same generic postedByItemPlatform/removedByItemPlatform data the 3
  // fields above already used -- the underlying MarketplaceListingJob rows were correct all along,
  // this endpoint just never read these 4 platforms' keys out). These read real values now.
  if (ch === 'poshmark') return it.marketplaceListedPoshmark === true;
  if (ch === 'mercari') return it.marketplaceListedMercari === true;
  if (ch === 'vinted') return it.marketplaceListedVinted === true;
  if (ch === 'grailed') return it.marketplaceListedGrailed === true;
  return it.marketplaceListedFacebook === true;
}

// Human-readable channel name, used by row()'s "Already posted?" button title. (2026-08-30,
// S-EXT-MARK-POSTED-PARITY -- kept separate from updateCount()'s local POST_LABELS map, which
// needs slightly different "on X" / "Post/List" phrasing for the List button.)
const CHANNEL_NAMES = {
  facebook: 'Facebook', craigslist: 'Craigslist', gumtree_au: 'Gumtree Australia',
  poshmark: 'Poshmark', mercari: 'Mercari', vinted: 'Vinted', grailed: 'Grailed'
};
function channelName(ch) { return CHANNEL_NAMES[ch] || 'this marketplace'; }

// Sets the marketplaceListed<Platform> field matching the currently-selected channel -- the
// write-side mirror of currentListedFlag's read-side channel->field map above. Used by
// markAlreadyPosted() after a successful manual mark (2026-08-30, S-EXT-MARK-POSTED-PARITY) so
// every channel updates its own field instead of always writing marketplaceListedFacebook.
function setCurrentListedFlag(it) {
  const ch = currentChannel();
  if (ch === 'craigslist') { it.marketplaceListedCraigslist = true; return; }
  if (ch === 'gumtree_au') { it.marketplaceListedGumtreeAu = true; return; }
  if (ch === 'poshmark') { it.marketplaceListedPoshmark = true; return; }
  if (ch === 'mercari') { it.marketplaceListedMercari = true; return; }
  if (ch === 'vinted') { it.marketplaceListedVinted = true; return; }
  if (ch === 'grailed') { it.marketplaceListedGrailed = true; return; }
  it.marketplaceListedFacebook = true;
}

// Facebook publishes automatically and manages sold-elsewhere removal; Craigslist does neither
// (the human owns the final publish + all verification), so hide the FB-only controls and show
// the Craigslist explainer when Craigslist is the selected channel.

// Suggestion only (never blocks the button): after a long run on one marketplace, mention that
// many sellers slow down. Counts come from background.js (fasRecordPostTime) and, for Vinted,
// fas-vinted.js (fasVintedPostTimes).
const FAS_PACE_SUGGEST_PER_HOUR = 12;
function showPaceHint(ch) {
  const el = $('paceHint'); if (!el) return;
  el.hidden = true;
  const key = ch === 'vinted' ? 'fasVintedPostTimes' : (['poshmark', 'mercari', 'grailed'].indexOf(ch) !== -1 ? 'fasPostTimes_' + ch.toUpperCase() : null);
  if (!key) return;
  try {
    chrome.storage.local.get([key], (st) => {
      const cutoff = Date.now() - 60 * 60 * 1000;
      const n = (Array.isArray(st && st[key]) ? st[key] : []).filter((t) => t > cutoff).length;
      if (n >= FAS_PACE_SUGGEST_PER_HOUR) {
        el.textContent = 'Suggestion: ' + n + ' items were listed here in the last hour. Some sellers slow down after long runs. This is up to you; nothing is delayed or blocked.';
        el.hidden = false;
      }
    });
  } catch (e) { /* storage unavailable: no hint */ }
}

// Vinted tab mark (1.0.78). 'live' = "Already on Vinted", null = not marked (or not the Vinted tab). A live item stays
// selectable: "Select all" leaves it out, but the organizer can tick it, and the row then says that posting again makes a
// second listing. The queue item carries vintedPostAgain so fas-vinted.js fills it as asked instead of skipping it.
// A Vinted draft is never marked and never blocks anything (the extension stopped creating drafts in 1.0.77).
async function loadVintedPresence() {
  try {
    const st = await chrome.storage.local.get(['fasVintedPresent']);
    VINTED_PRESENT = st.fasVintedPresent && typeof st.fasVintedPresent === 'object' ? st.fasVintedPresent : {};
  } catch (e) { VINTED_PRESENT = {}; }
}
function vintedPresenceOf(it) {
  if (currentChannel() !== 'vinted' || !self.FAS_VINTED_DRAFTS) return null;
  return self.FAS_VINTED_DRAFTS.popupPresence(it, [], VINTED_PRESENT, Date.now());
}
// 1.0.118: 'covered' is treated like 'live' (left out of Select all, still selectable): Vinted removes a part of a listed kit as a duplicate.
function vintedLiveOnVinted(it) { return vintedPresenceOf(it) !== null; }
function vintedPostAgainNote(it) {
  return vintedPresenceOf(it) === 'covered'
    ? 'Vinted already has “' + it.vintedDuplicateOf + '”, which covers this. Vinted removes the second one as a duplicate.'
    : 'Already on Vinted. Posting again makes a second listing.';
}

// 1.0.78 (owner report 2026-10-27, "the UI is so cluttered now"): the separate "N items hidden", "N items skipped:
// local pickup only" and "N items already on Vinted" paragraphs are one short line, with the details behind "why?".
// counts = { ineligible, pickup, live, channel }. Returns { line, why: [sentences] } or null when there is nothing to say.
function hiddenSummary(counts) {
  const c = counts || {};
  const ineligible = Number(c.ineligible) || 0;
  const pickup = Number(c.pickup) || 0;
  const live = Number(c.live) || 0;
  const oneOff = Array.isArray(c.oneOff) ? c.oneOff : [];
  const ch = c.channel || 'this marketplace';
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
  const parts = [];
  if (ineligible) parts.push(ineligible + ' not eligible');
  if (pickup) parts.push(pickup + ' pickup only');
  if (oneOff.length) parts.push(plural(oneOff.length, 'one-off kit', 'one-off kits'));
  const hidden = ineligible + pickup + oneOff.length;
  const bits = [];
  if (hidden) bits.push(hidden + ' hidden: ' + parts.join(', '));
  if (live) bits.push(live + ' already on ' + ch);
  if (!bits.length) return null;
  const why = [];
  if (ineligible) why.push(plural(ineligible, 'item does', 'items do') + ' not fit ' + ch + '\'s categories. Check "Show all items" to see ' + (ineligible === 1 ? 'it' : 'them') + '.');
  if (pickup) why.push(plural(pickup, 'item is', 'items are') + ' local pickup only. ' + ch + ' has no local pickup (the buyer always pays for shipping). Check "Show local pickup only items" to see ' + (pickup === 1 ? 'it' : 'them') + '.');
  if (oneOff.length) why.push((oneOff.length === 1 ? 'A kit' : 'Kits') + ' made for one buyer: ' + oneOff.join(', ') + '. Check "Show one-off kits" to list ' + (oneOff.length === 1 ? 'it' : 'one') + ' anyway.');
  if (live) why.push(plural(live, 'item is', 'items are') + ' already listed on ' + ch + '. Select all leaves ' + (live === 1 ? 'it' : 'them') + ' out. Tick one yourself to post it again; that makes a second listing.');
  return { line: bits.join('. ') + '.', why };
}
function renderHiddenSummary(counts) {
  const box = $('hiddenSummary');
  if (!box) return;
  const s = hiddenSummary(counts);
  if (!s) { box.hidden = true; return; }
  box.hidden = false;
  $('hiddenSummaryLine').textContent = s.line;
  $('hiddenSummaryWhy').innerHTML = s.why.map((w) => '<div>' + esc(w) + '</div>').join('');
}

function onChannelChange() {
  const ch = currentChannel();
  // 1.0.90: selections are per channel. Items ticked for another marketplace (often already listed here) are never carried over.
  selected.clear();
  showPaceHint(ch);
  const fb = ch === 'facebook';
  const cl = ch === 'craigslist';
  const gt = ch === 'gumtree_au';
  // 2026-08-22 (S-EXT-AUTOPUBLISH-POLICY) CORRECTED: Poshmark/Mercari/Grailed now DO support
  // auto-publish (see each content script's own file header for the corrected policy and the
  // per-platform ban-risk research this is based on) -- the prior "none of these four auto-
  // publish" comment was a real deviation from the 2026-07-17 locked decision, not a faithful
  // caution. Vinted stays fill-and-stop only: real, current, escalating platform enforcement
  // specifically against crosslisting/automation software (see fas-vinted.js's own file header) --
  // autoPublishRow stays hidden for Vinted, same as Gumtree Australia.
  // REVERSED for Mercari 2026-09-22 (S-EXT-MERCARI-NO-AUTOPUBLISH, per claude_docs/architecture/
  // marketplace-ban-risk-playbook.md Part 4/Mercari): the "no evidence Mercari bans for
  // automation" premise above didn't survive deeper research -- Mercari's own Prohibited Conduct
  // policy names automated posting tools directly. Mercari now gets the exact same carve-out as
  // Vinted: autoPublishRow hidden, no toggle, hardcoded fill-and-stop. Poshmark/Grailed untouched.
  const posh = ch === 'poshmark';
  const merc = ch === 'mercari';
  const vinted = ch === 'vinted';
  const grailed = ch === 'grailed';
  // autoPublishRow (2026-08-06): Publish automatically now applies to Craigslist too --
  // shown for both channels, no longer FB-only. fas-craigslist.js's doPreviewStep clicks
  // Craigslist's own publish button when checked, same as fas-content.js already does for FB.
  // ADR-102 (2026-08-09): hidden for Gumtree Australia -- fas-gumtree-au.js never auto-fills or
  // auto-submits anything (manual-assist only), so there is nothing for this checkbox to control.
  const fbNote = $('fbPublishNote'); if (fbNote) fbNote.hidden = !fb;
  const clNote = $('clPostNote'); if (clNote) clNote.hidden = !cl;
  const gtNote = $('gtPostNote'); if (gtNote) gtNote.hidden = !gt;
  const poshNote = $('poshPostNote'); if (poshNote) poshNote.hidden = !posh;
  const mercNote = $('mercPostNote'); if (mercNote) mercNote.hidden = !merc;
  const vintedNote = $('vintedPostNote'); if (vintedNote) vintedNote.hidden = !vinted;
  const grailedNote = $('grailedPostNote'); if (grailedNote) grailedNote.hidden = !grailed;
  // (2026-08-22) Gumtree AU (no publish step built yet), Vinted, and Mercari (both real
  // ban-risk carve-outs -- see each content script's own file header) hide the shared checkbox
  // now -- Poshmark/Grailed still show it same as FB/Craigslist. Mercari added 2026-09-22
  // (S-EXT-MERCARI-NO-AUTOPUBLISH).
  const autoPublishRow = $('autoPublishRow'); if (autoPublishRow) autoPublishRow.hidden = gt || vinted || merc;
  loadAutoPublishSetting(ch);
  const removeSetting = document.querySelector('.removeSetting'); if (removeSetting) removeSetting.hidden = !fb;
  // (2026-08-08 fix) The item list's LISTED badges/hide-filter are channel-specific (see
  // currentListedFlag above) but this handler never used to re-render on channel switch, so
  // switching "Post to" showed stale badges from whichever channel was selected on load.
  if (cl) renderCraigslistLoginNote(); else { const n = $('clLoginNote'); if (n) n.hidden = true; }
  if (gt) renderGumtreeAuLoginNote(); else { const n = $('gtLoginNote'); if (n) n.hidden = true; }
  // Per-marketplace category eligibility (S-EXT-BATCH-2026-08-19) -- "Show all items" only makes
  // sense (and only shows) on a channel that actually has an eligibility rule.
  const showAllRow = $('showAllItemsRow');
  if (showAllRow) showAllRow.hidden = !PLATFORM_ELIGIBILITY_KEY[ch];
  const showPickRow = $('showPickupOnlyRow');
  if (showPickRow) showPickRow.hidden = PICKUP_INCOMPATIBLE_PLATFORMS.indexOf(String(ch || '').toUpperCase()) === -1;
  checkResumeableQueue(ch);
  if (ITEMS.length) render();
  updateCount();
}

// (S-EXT-BATCH-2026-08-19) Background.js durably persists each of the 4 new platforms' posting
// queues (fasPoshmarkQueue/fasMercariQueue/fasVintedQueue/fasGrailedQueue + matching *Index) so
// the content script can resume correctly across full-page navigations -- but popup.js itself
// never checked for one on load/channel-switch, so an organizer who closed the popup mid-run
// (e.g. after being kicked to a captcha screen on the marketplace tab) and reopened it just saw
// the full, un-filtered item picker again, with no indication a run was already in progress and a
// real risk of re-selecting and starting a second, conflicting queue. Shows a small banner
// instead, offering to reopen the marketplace tab directly rather than re-picking items.
async function checkResumeableQueue(channel) {
  const banner = $('resumeQueueBanner');
  if (!banner) return;
  const cfg = QUEUE_STORAGE_KEYS[channel];
  if (!cfg) { banner.hidden = true; return; }
  const st = await chrome.storage.local.get([cfg.queue, cfg.index, 'fasAutoQueued']);
  const queue = st[cfg.queue] || [];
  const index = st[cfg.index] || 0;
  if (!queue.length || index >= queue.length) { banner.hidden = true; return; }
  banner.hidden = false;
  // 2026-10-21: a queue the auto queue loaded and nobody has started yet gets its own notice.
  const auto = (st.fasAutoQueued || {})[channel.toUpperCase()];
  if (auto && index === 0 && queue[0] && auto.firstId === queue[0].id) {
    banner.innerHTML = queue.length + ' item' + (queue.length === 1 ? '' : 's') + ' queued for ' + esc(cfg.label) +
      ' by your auto queue. <button type="button" class="link" id="resumeQueueBtn">Open the ' + esc(cfg.label) + ' tab</button> to post.';
    const abtn = document.getElementById('resumeQueueBtn');
    if (abtn) abtn.onclick = () => { if (isChannelPaused(channel)) return; openQueueTabFor(channel, cfg); };
    return;
  }
  banner.innerHTML = 'A ' + esc(cfg.label) + ' posting run is already in progress (item ' + (index + 1) + ' of ' + queue.length + '). ' +
    '<button type="button" class="link" id="resumeQueueBtn">Reopen that tab</button> instead of picking items again.';
  const btn = document.getElementById('resumeQueueBtn');
  if (btn) btn.onclick = () => { if (isChannelPaused(channel)) return; openQueueTabFor(channel, cfg); };
}

// 1.0.90: Facebook and Grailed queues are tied to the tab the worker opens for them (a tab opened any other way only fills, it
// never auto-publishes), so their "open / reopen the tab" goes through the worker. Other channels open the tab directly as before.
let queueTabOpening = false;
async function openQueueTabFor(channel, cfg) {
  if (queueTabOpening) return;
  queueTabOpening = true;
  if (channel === 'facebook' || channel === 'grailed') {
    try { await send({ type: 'openQueueTab', platform: channel.toUpperCase() }); } catch (e) { /* the popup closes either way */ }
  } else {
    try { await send({ type: 'touchQueue', platform: channel.toUpperCase() }); } catch (e) { /* the tab opens either way */ }
    chrome.tabs.create({ url: CFG[cfg.postUrlKey] });
  }
  window.close();
}

// (2026-08-08) Best-effort informational note -- last DOM-observed Craigslist login state from
// fas-craigslist.js's isLoggedIntoCraigslist (reported via background.js's
// craigslistLoginStateObserved handler). Never a hard gate, purely context: explains why a
// guest-posted listing needs the "I posted" confirm click, and why unattended auto-renew will
// notify instead of posting when the last known state is logged-out. May be stale or
// never-observed (loggedIn null) -- the note stays hidden in that case rather than guessing.
async function renderCraigslistLoginNote() {
  const n = $('clLoginNote');
  if (!n) return;
  const r = await send({ type: 'getCraigslistLoginState' });
  if (!r || !r.ok || r.loggedIn == null) { n.hidden = true; return; }
  n.hidden = false;
  n.textContent = r.loggedIn
    ? 'Craigslist: logged in as of the last check.'
    : 'Craigslist: not logged in as of the last check. Guest posts need email verification, and unattended auto-renew will notify you instead of posting until you\'re logged in.';
}

// (ADR-102, 2026-08-09) Same best-effort informational note as renderCraigslistLoginNote above,
// for Gumtree Australia -- more load-bearing here since Gumtree AU's ENTIRE posting flow is
// login-walled (unlike Craigslist's guest-postable flow), so "not logged in" is the single
// biggest reason an unattended renewal would silently fail to post.
async function renderGumtreeAuLoginNote() {
  const n = $('gtLoginNote');
  if (!n) return;
  const r = await send({ type: 'getGumtreeAuLoginState' });
  if (!r || !r.ok || r.loggedIn == null) { n.hidden = true; return; }
  n.hidden = false;
  n.textContent = r.loggedIn
    ? 'Gumtree Australia: logged in as of the last check.'
    : 'Gumtree Australia: not logged in as of the last check. Sign in before posting, and unattended auto-renew will notify you instead of trying until you\'re logged in.';
}

// Per-marketplace category eligibility (S-EXT-BATCH-2026-08-19): true when `it` is INELIGIBLE
// for the current channel per getExtensionItems' `eligibility` object -- false for facebook (its
// own dedicated fbBlocked handling below) or when the item has no eligibility data at all (fails
// open, same posture as fbBlocked below never crashing on missing data). craigslist/gumtree_au now
// DO have real rules (S-CROSS-MARKETPLACE-AUDIT-2026-09-03) -- this comment previously said they
// didn't, which was true when written but is stale now.
function isIneligibleOnCurrentChannel(it) {
  const key = PLATFORM_ELIGIBILITY_KEY[currentChannel()];
  if (!key || !it.eligibility || !it.eligibility[key]) return false;
  return it.eligibility[key].eligible === false;
}
function ineligibleReason(it) {
  const key = PLATFORM_ELIGIBILITY_KEY[currentChannel()];
  return (key && it.eligibility && it.eligibility[key] && it.eligibility[key].reason) || 'Not eligible for this marketplace.';
}
// 1.0.71 (2026-10-27): a non-blocking note the server attaches to an ELIGIBLE item for this channel (today only Poshmark:
// "Over 5 lb: Poshmark deducts a label upgrade fee from your earnings"). '' when there is none.
function eligibleNote(it) {
  const key = PLATFORM_ELIGIBILITY_KEY[currentChannel()];
  const e = key && it.eligibility && it.eligibility[key];
  return e && e.eligible !== false && typeof e.note === 'string' ? e.note : '';
}
// 1.0.71 (2026-10-27): what Poshmark will deduct from earnings for this item's heavier label, from the server's
// item.poshmarkLabel (packages/backend/src/services/poshmarkLabelSurcharge.ts). '' for 5 lb and under or no data.
function poshLabelAmountText(it) {
  const p = it && it.poshmarkLabel;
  if (!p || typeof p !== 'object') return '';
  if (p.fullLabelCost === true) return p.surchargeUsd != null ? 'about $' + Number(p.surchargeUsd).toFixed(2) : 'full shipping cost';
  return p.surchargeUsd != null && Number(p.surchargeUsd) > 0 ? '$' + Number(p.surchargeUsd).toFixed(2) : '';
}

// S-VINTED-PICKUP-ONLY (2026-10-05): marketplaces with no local-pickup / no-shipping option. Verified live on
// Vinted 2026-10-05 (the sell form has no meet-up choice; "The buyer always pays for shipping"). Items the organizer
// marked local pickup only (payload `localPickupOnly`, the RAW organizer flag, not the weight-forced shippingOverride)
// are kept out of these platforms' list/queue/count and surfaced in a note instead. Uppercase platform keys, same casing
// as PLATFORM_ELIGIBILITY_KEY. Adding a platform later is a one-word change here; do not add one until verified.
// 2026-10-20: Mercari and Poshmark added (Weber grill, marked local pickup only, was offered to Mercari). Poshmark's Community
// Guidelines prohibit arranging pickup/meetups in place of shipping; Mercari's own listing flow this extension drives is shipping
// labels only (its local pickup exists only in a few metros, not set up through this flow).
const PICKUP_INCOMPATIBLE_PLATFORMS = ['VINTED', 'MERCARI', 'POSHMARK'];
function isPickupOnlyBlockedOnChannel(it, channel) {
  return !!it && it.localPickupOnly === true &&
    PICKUP_INCOMPATIBLE_PLATFORMS.indexOf(String(channel || '').toUpperCase()) !== -1;
}
function isPickupOnlyBlockedOnCurrentChannel(it) { return isPickupOnlyBlockedOnChannel(it, currentChannel()); }

// (2026-09-03, S-EXT-ITEM-SEARCH) Top-level segment of item.category (which can be a full
// breadcrumb like "Sporting Goods:Golf:Golf Clubs & Equipment:Golf Clubs" or a plain label like
// "Musical Instruments & Gear") used to group items into collapsible sections within a sale.
// Falls back to 'Other' for items with no category at all.
// (2026-09-03, S-EXT-ITEM-SEARCH bugfix -- Patrick-reported live: category header showed literal
// "&AMP;" text) Some items' category field is stored already HTML-entity-encoded upstream (e.g.
// "Musical Instruments &amp; Gear" as literal text, not a real ampersand) -- decode the common
// named entities before display so esc() below doesn't double-escape them.
function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, '\'').replace(/&apos;/g, '\'');
}

function categoryLabel(it) {
  const raw = decodeEntities((it.category || '').split(':')[0]).trim();
  return raw || 'Other';
}

function render() {
  const hideListed = $('hideListed').checked;
  const showAllEl = $('showAllItems');
  const showAll = !!(showAllEl && showAllEl.checked);
  const list = $('list'); list.innerHTML = '';
  const q = searchQuery;
  const groups = {};
  let hiddenIneligibleCount = 0;
  let hiddenPickupOnlyCount = 0; // S-VINTED-PICKUP-ONLY
  const hiddenOneOffKits = []; // 1.0.108: kits made for one buyer, hidden until "Show one-off kits" is checked
  const showOneOff = $('showOneOffKits');
  const oneOffRow = $('showOneOffKitsRow');
  if (oneOffRow) oneOffRow.hidden = !ITEMS.some((it) => it.oneOffKit === true);
  let vintedLiveCount = 0; // 1.0.78: shown and selectable, but left out of "Select all"
  const poshLabelItems = []; // 1.0.71: shown Poshmark items that will carry a label deduction
  let hiddenBySearchCount = 0;
  ITEMS.forEach((it) => {
    if (hideListed && currentListedFlag(it)) return;
    if (it.oneOffKit === true && !(showOneOff && showOneOff.checked)) { hiddenOneOffKits.push(it); return; }
    // S-VINTED-PICKUP-ONLY: never shown (not even under "Show all items" -- the platform cannot sell it as intended),
    // never selectable; also drop any stale selection carried over from another channel so the count stays honest.
    // 2026-10-20: "Show local pickup only items" reveals them (greyed out, never selectable) so the organizer can see what is being held back.
    if (isPickupOnlyBlockedOnCurrentChannel(it)) {
      selected.delete(it.id);
      const showPick = $('showPickupOnly');
      if (!(showPick && showPick.checked)) { hiddenPickupOnlyCount++; return; }
    }
    // (2026-09-19, S-EXT-FB-COIN-HIDE) Facebook coin/currency items previously stayed visible
    // with a disabled checkbox + badge instead of being hidden like every other channel's
    // ineligible items -- fold facebookRestricted into the same default-hide filter.
    if (!showAll && (isIneligibleOnCurrentChannel(it) || (currentChannel() === 'facebook' && it.facebookRestricted === true))) { hiddenIneligibleCount++; return; }
    if (q) {
      const haystack = ((it.title || '') + ' ' + (it.category || '') + ' ' + self.FAS_KIT.kitComponents(it).map((c) => c.title).join(' ')).toLowerCase();
      if (!haystack.includes(q)) { hiddenBySearchCount++; return; }
    }
    if (vintedLiveOnVinted(it)) vintedLiveCount++;
    const bySale = (groups[it.saleTitle] = groups[it.saleTitle] || {});
    const cat = categoryLabel(it);
    (bySale[cat] = bySale[cat] || []).push(it);
    if (currentChannel() === 'poshmark' && poshLabelAmountText(it)) poshLabelItems.push(it);
  });
  const eligKey = PLATFORM_ELIGIBILITY_KEY[currentChannel()];
  renderHiddenSummary({
    ineligible: (eligKey || currentChannel() === 'facebook') && !showAll ? hiddenIneligibleCount : 0,
    pickup: hiddenPickupOnlyCount,
    live: vintedLiveCount,
    oneOff: hiddenOneOffKits.map((it) => (it.title || 'Kit') + ' (' + self.FAS_KIT.itemQuantity(it) + ' can be made)'),
    channel: channelName(currentChannel()),
  });
  const poshNote = $('poshLabelNote');
  if (poshNote) {
    if (poshLabelItems.length) {
      poshNote.hidden = false;
      poshNote.textContent = 'Poshmark will deduct a heavier-label cost from your earnings when these sell: ' +
        poshLabelItems.map((it) => (it.title || 'Item') + ' (' + poshLabelAmountText(it) + ')').join(', ') +
        '. Its prepaid label covers up to 5 lb; 5-10 lb costs $5, 10-15 lb $10, 15-25 lb $15, and over 25 lb the full shipping cost.';
    } else {
      poshNote.hidden = true;
    }
  }
  const saleTitles = Object.keys(groups);
  if (!saleTitles.length) {
    if (q && hiddenBySearchCount > 0) {
      list.innerHTML = '<div class="status">No items match &ldquo;' + esc(searchInputValue()) + '&rdquo;.</div>';
    } else if (hiddenIneligibleCount > 0 && !showAll) {
      list.innerHTML = '<div class="status">All items on this sale are hidden as not eligible for this marketplace. Check "Show all items" above to see them.</div>';
    } else if (hiddenOneOffKits.length > 0) {
      list.innerHTML = '<div class="status">Only one-off kits are left. Check "Show one-off kits" above to see them.</div>';
    } else if (hiddenPickupOnlyCount > 0) {
      list.innerHTML = '<div class="status">All remaining items are local pickup only, which ' + esc(channelName(currentChannel())) + ' does not support.</div>';
    } else {
      list.innerHTML = '<div class="status">All items are already listed. Uncheck "Hide items already listed" to see them.</div>';
    }
  }
  // Collapsible category sections (2026-09-03, S-EXT-ITEM-SEARCH -- Patrick-reported live: "hard
  // to find things when you have more than a few items to list"). Sale header stays a plain div
  // (usually just one sale); each category within it is a <details> (open by default, so nothing
  // that was visible before this change becomes hidden by default -- collapsing is opt-in).
  saleTitles.forEach((saleTitle) => {
    const h = document.createElement('div'); h.className = 'sale-group'; h.textContent = saleTitle; list.appendChild(h);
    const bySale = groups[saleTitle];
    Object.keys(bySale).sort().forEach((cat) => {
      const items = bySale[cat];
      const det = document.createElement('details'); det.className = 'category-group'; det.open = true;
      const sum = document.createElement('summary');
      sum.innerHTML = '<span>' + esc(cat) + '</span><span>' + items.length + '</span>';
      det.appendChild(sum);
      items.forEach((it) => det.appendChild(row(it)));
      list.appendChild(det);
    });
  });
  // (2026-08-30, S-EXT-SELECT-ALL) Recompute the selectable-id set from exactly what's on
  // screen right now (same fbBlocked exclusion row() itself applies), then sync the button's
  // label to whether everything currently visible is already selected.
  visibleSelectableIds = [];
  saleTitles.forEach((saleTitle) => {
    const bySale = groups[saleTitle];
    Object.keys(bySale).forEach((cat) => {
      bySale[cat].forEach((it) => {
        // 1.0.78: an item already live on Vinted is left out of Select all but stays selectable by hand.
        const blocked = (currentChannel() === 'facebook' && it.facebookRestricted === true) || isPickupOnlyBlockedOnCurrentChannel(it) || vintedLiveOnVinted(it);
        if (!blocked) visibleSelectableIds.push(it.id);
      });
    });
  });
  // 1.0.90: drop any selection that is not on screen now (hidden as already listed, by search, or by a filter).
  renderedIds = new Set();
  saleTitles.forEach((saleTitle) => { Object.keys(groups[saleTitle]).forEach((cat) => { groups[saleTitle][cat].forEach((it) => renderedIds.add(it.id)); }); });
  Array.from(selected).forEach((id) => { if (!renderedIds.has(id)) selected.delete(id); });
  const selectAllBtn = $('selectAllBtn');
  if (selectAllBtn) {
    const allSelected = visibleSelectableIds.length > 0 && visibleSelectableIds.every((id) => selected.has(id));
    selectAllBtn.textContent = allSelected ? 'Deselect all' : 'Select all';
    selectAllBtn.disabled = visibleSelectableIds.length === 0;
  }
  updateCount();
}

function searchInputValue() {
  const el = $('itemSearch');
  return el ? el.value.trim() : '';
}

function row(it) {
  const d = document.createElement('div'); d.className = 'item';
  const img = it.photoUrls && it.photoUrls[0] ? '<img src="' + esc(it.photoUrls[0]) + '">' : '<img>';
  // Facebook Commerce Policy: coins/currency items cannot be listed on Facebook Marketplace.
  // Backend (extensionController.ts getExtensionItems) computes facebookRestricted per item --
  // this only disables the checkbox / shows a badge on the FACEBOOK channel specifically; the
  // same item stays fully selectable on Craigslist/Gumtree AU. The backend's markItemListed is
  // still the authoritative reject -- this is UI guidance, not the real gate.
  const pickupBlocked = isPickupOnlyBlockedOnCurrentChannel(it);
  const fbBlocked = (currentChannel() === 'facebook' && it.facebookRestricted === true) || pickupBlocked;
  // 1.0.78: already live on Vinted: a small mark, never a disabled checkbox. Ticking it shows vintedPostAgainNote.
  const vPresence = vintedPresenceOf(it);
  // "Already posted?" manual mark -- covers the case where the organizer posted this item by
  // hand on the current channel (extension automation stalled, or they just did it themselves
  // directly on that marketplace). GENERALIZED 2026-08-30 (S-EXT-MARK-POSTED-PARITY,
  // Patrick-directed -- "make it so the others are similar to facebook with the already posted
  // buttons"): used to be Facebook-only; now offered on every channel, for any item this
  // extension doesn't already think is posted there. fbBlocked stays Facebook-only (it's a real
  // Facebook Commerce Policy restriction on coin/currency items -- see fbBlocked above), so on
  // the Facebook channel a blocked item still correctly gets no button; every other channel has
  // no such restriction and fbBlocked is always false there.
  const showMarkPosted = !fbBlocked && !currentListedFlag(it);
  // Per-marketplace category eligibility (S-EXT-BATCH-2026-08-19) -- render() already hides an
  // ineligible item entirely unless "Show all items" is checked, so by the time row() sees one,
  // the organizer has explicitly opted in to seeing it. UNLIKE fbBlocked above, the checkbox
  // stays ENABLED here -- this is a soft category-text heuristic, not an absolute platform policy,
  // and there is deliberately no server-side reject for these 4 platforms (see extensionController.ts
  // markItemListed's comment) specifically so this override can actually be used, not just viewed.
  const ineligible = isIneligibleOnCurrentChannel(it);
  // Kits (2026-10-16): a clear KIT badge, the quantity that will be listed, and the component list, so the operator
  // sees exactly what is being posted. Everything else about the row is identical to a normal item.
  const kit = self.FAS_KIT.isKit(it);
  const kitComps = kit ? self.FAS_KIT.kitComponents(it) : [];
  const qty = self.FAS_KIT.itemQuantity(it);
  const kitSummary = kitComps.map((c) => (c.quantity > 1 ? c.quantity + ' x ' : '') + c.title).join(', ');
  // 1.0.78 row layout (owner report 2026-10-27: badges squeezed a kit title to "C." and wrapped the price into a
  // one-word column): the title gets its own full-width line; price, condition, quantity, the small badges and the
  // "Already posted?" text link share one wrapping line below it, ending with the kit list (truncated, full list on hover;
  // it wraps to its own line when there is no room); then, for a ticked live Vinted item, the one-line post-again note.
  const facts = '$' + (it.price != null ? Number(it.price).toFixed(2) : '-') +
    (it.condition ? ' · ' + esc(it.condition) : '') + (kit ? ' · ' + qty + ' can be made' : qty > 1 ? ' · qty ' + qty : '');
  d.innerHTML = img +
    '<div class="meta"><div class="t" title="' + esc(it.title) + '">' + esc(it.title) + '</div>' +
    '<div class="sub"><span class="facts">' + facts + '</span>' +
    (kit ? '<span class="badge badge-kit" title="Kit: ' + esc(kitSummary || 'bundle of items') + '">' + (it.oneOffKit === true ? 'ONE-OFF KIT' : 'KIT') + '</span>' : '') +
    (currentListedFlag(it) && vPresence !== 'live' ? '<span class="badge">LISTED</span>' : '') +
    (vPresence === 'live' ? '<span class="badge badge-live" title="This item is already listed on ' + esc(channelName(currentChannel())) + '">On Vinted</span>' : '') +
    (vPresence === 'covered' ? '<span class="badge badge-live" title="On Vinted as part of “' + esc(it.vintedDuplicateOf) + '”">COVERED</span>' : '') +
    (pickupBlocked ? '<span class="badge badge-blocked" title="Marked local pickup only; ' + esc(channelName(currentChannel())) + ' cannot sell it as intended">PICKUP ONLY</span>' : '') +
    (fbBlocked && !pickupBlocked ? '<span class="badge badge-blocked" title="' + esc(it.facebookRestrictedReason || 'Not allowed on Facebook Marketplace') + '">NOT ALLOWED ON FB</span>' : '') +
    (ineligible ? '<span class="badge badge-blocked" title="' + esc(ineligibleReason(it)) + '">MAY NOT FIT</span>' : '') +
    (!ineligible && eligibleNote(it) ? '<span class="badge" title="' + esc(eligibleNote(it)) + '">' + (currentChannel() === 'poshmark' && poshLabelAmountText(it) ? 'LABEL ' + esc(poshLabelAmountText(it)) : 'NOTE') + '</span>' : '') +
    (showMarkPosted ? '<button type="button" class="markPostedBtn" title="I already posted this item to ' + esc(channelName(currentChannel())) + ' myself, outside the extension">Already posted?</button>' : '') +
    (kit ? '<span class="kitline" title="' + esc(kitSummary) + '">Includes: ' + (kitSummary ? esc(kitSummary) : '(no components listed)') + '</span>' : '') +
    '</div>' +
    (vPresence ? '<div class="postAgainNote" hidden>' + esc(vintedPostAgainNote(it)) + '</div>' : '') +
    '</div>' +
    '<input type="checkbox" class="cb"' + (fbBlocked ? ' disabled title="' + esc(pickupBlocked ? 'Local pickup only' : (it.facebookRestrictedReason || 'Not allowed on Facebook Marketplace')) + '"' : '') + '>';
  const cb = d.querySelector('.cb');
  const againNote = d.querySelector('.postAgainNote');
  const showAgain = () => { if (againNote) againNote.hidden = !(cb && cb.checked); };
  if (fbBlocked) {
    // Make sure a coin/currency item can't sneak into the selected set (e.g. selected while on
    // a different channel, then the organizer switches to Facebook without re-clicking it).
    selected.delete(it.id);
  } else if (cb) {
    cb.checked = selected.has(it.id);
    showAgain();
    const toggle = () => { cb.checked = !cb.checked; sync(it.id, cb.checked); showAgain(); };
    d.onclick = (e) => { if (e.target !== cb) toggle(); };
    cb.onclick = (e) => { e.stopPropagation(); sync(it.id, cb.checked); showAgain(); };
  }
  if (showMarkPosted) {
    const markBtn = d.querySelector('.markPostedBtn');
    if (markBtn) markBtn.onclick = (e) => { e.stopPropagation(); markAlreadyPosted(it, markBtn); };
  }
  return d;
}

// Manual "I already posted this myself" action (see showMarkPosted in row() above). Calls the
// extension worker's markAlreadyPosted passthrough (background.js), which hits the backend's
// POST /extension/items/:id/mark-posted (extensionController.ts markItemAlreadyPostedManually)
// -- writes a real MarketplaceListingJob POST/POSTED row, the same shape a genuine automated
// post creates, so the item both stops showing as "available to push" and re-enters reverse
// sold-detection. On success, updates local state in place (same optimistic-update approach as
// sync()/updateCount() elsewhere in this file) and re-renders instead of re-fetching the whole
// item list. GENERALIZED 2026-08-30 (S-EXT-MARK-POSTED-PARITY): sends the current channel as
// `platform` (currentChannel()'s raw values -- 'facebook'/'craigslist'/'gumtree_au'/'poshmark'/
// 'mercari'/'vinted'/'grailed' -- uppercase exactly to VALID_LISTING_PLATFORMS' enum casing, e.g.
// 'gumtree_au'.toUpperCase() === 'GUMTREE_AU', confirmed against extensionController.ts) instead
// of always defaulting server-side to FACEBOOK, and sets the matching marketplaceListed<Platform>
// field via setCurrentListedFlag() instead of always writing marketplaceListedFacebook.
async function markAlreadyPosted(it, btn) {
  btn.disabled = true;
  btn.textContent = 'Marking…';
  const r = await send({ type: 'markAlreadyPosted', itemId: it.id, platform: currentChannel().toUpperCase() });
  if (!r || !r.ok) {
    btn.disabled = false;
    btn.textContent = 'Already posted?';
    const msg = (r && r.error) || 'Something went wrong. Please try again.';
    setStatus(esc(msg));
    setTimeout(() => { if ($('controls') && !$('controls').hidden) $('status').hidden = true; }, 4000);
    return;
  }
  setCurrentListedFlag(it);
  selected.delete(it.id);
  render();
}

function sync(id, on) { on ? selected.add(id) : selected.delete(id); updateCount(); }
function updateCount() {
  $('selCount').textContent = selected.size;
  const btn = $('listBtn');
  btn.disabled = queueStarting || selected.size === 0 || isChannelPaused(currentChannel());
  const ch = currentChannel();
  // ADR-102 (2026-08-09): generalized from a single craigslist-vs-not check to a small map so
  // Gumtree Australia gets its own label without re-deriving this logic a third time.
  const POST_LABELS = {
    craigslist: 'on Craigslist', gumtree_au: 'on Gumtree Australia',
    // 2026-08-18 dispatch: Poshmark/Mercari/Vinted/Grailed.
    poshmark: 'on Poshmark', mercari: 'on Mercari', vinted: 'on Vinted', grailed: 'on Grailed'
  };
  const where = POST_LABELS[ch] || 'on Marketplace';
  const verb = POST_LABELS[ch] ? 'Post' : 'List';
  btn.textContent = selected.size ? verb + ' ' + selected.size + ' ' + where : (POST_LABELS[ch] ? ('Post selected ' + where) : 'List selected on Marketplace');
}

async function startQueue() {
  // 1.0.90: single flight. A second click while the first is still building the queue is ignored.
  if (queueStarting) return;
  queueStarting = true;
  if ($('listBtn')) $('listBtn').disabled = true;
  let started = false;
  try {
    started = await startQueueOnce();
  } finally {
    // Every successful start closes this window; only a start that did nothing re-enables the button.
    if (!started) { queueStarting = false; updateCount(); }
  }
}

async function startQueueOnce() {
  // Per-marketplace pause: never open a posting tab for a paused channel (background.js also refuses).
  if (isChannelPaused(currentChannel())) { updateCount(); return false; }
  // 2026-10-19: re-read the items from FindA.Sale right before building the queue. ITEMS is loaded when this window opens, so a
  // weight, price or description saved on FindA.Sale afterwards was invisible to the run (Patrick saved the Jones sign's weight and
  // Mercari still stopped for "no confirmed weight"). Selection is by item id and is untouched; a failed refresh keeps the loaded list.
  try {
    const fresh = await send({ type: 'getItems' });
    if (fresh && fresh.ok && fresh.data && Array.isArray(fresh.data.items) && fresh.data.items.length) {
      ITEMS = fresh.data.items;
      if (fresh.data.organizer) ORGANIZER = fresh.data.organizer;
    }
  } catch (e) { /* keep the list already loaded */ }
  // Facebook Commerce Policy defense-in-depth: row() already disables the checkbox and
  // prunes `selected`, but re-filter here too in case of a stale selection (e.g. selection
  // made before an item's facebookRestricted flag was known). fas-content.js's own pre-submit
  // check is the real gate for Facebook -- this only avoids uselessly opening a Facebook tab
  // for a blocked item.
  // GENERALIZED S-CROSS-MARKETPLACE-AUDIT-2026-09-03: the same stale-selection re-filter now also
  // applies to every OTHER channel with a real eligibility rule (Craigslist/Gumtree AU/Grailed/
  // Poshmark/Mercari/Vinted), using the generic isIneligibleOnCurrentChannel() helper -- previously
  // only Facebook got this defense-in-depth re-check here, so a stale selection on any other
  // platform (e.g. selected before "Show all items" was toggled off again) could still queue an
  // item its own tab was supposed to hide.
  const ch = currentChannel();
  // S-EXT-FB-ACCOUNT-UNAVAILABLE: don't open Facebook's posting page for an account Facebook has
  // locked. The banner's Retry button re-checks and lifts this once access is back.
  if (ch === 'facebook' && fbAccountUnavailable) {
    await renderFacebookAccountBanner();
    if (fbAccountUnavailable) return false;
  }
  const queue = ITEMS.filter((it) => selected.has(it.id) && renderedIds.has(it.id))
    .filter((it) => !(ch === 'facebook' && it.facebookRestricted === true))
    .filter((it) => !isIneligibleOnCurrentChannel(it))
    .filter((it) => !isPickupOnlyBlockedOnCurrentChannel(it)) // S-VINTED-PICKUP-ONLY defense-in-depth
    .map((it) => ({
    id: it.id, title: it.title, price: it.price, condition: it.condition,
    conditionRaw: it.conditionRaw, conditionGrade: it.conditionGrade, // fas-condition.js
    // Kits (2026-10-16): description (with the "Includes:" list ensured), quantity (the item's current stock),
    // isKit and kitComponents. Applies to every item; a non-kit gets isKit:false and its own description unchanged.
    ...self.FAS_KIT.queueFields(it),
    category: it.category,
    // S-EXT-BATCH-12 (2026-08-20): categoryBreadcrumb -- the original full eBay-taxonomy breadcrumb,
    // now sent alongside the cleaner `category` (see extensionController.ts's comment on the `category`
    // field build for the full reasoning). Passed through unconditionally the same way every other
    // field on this map already is; absent stays undefined, same never-invent rule as everywhere else.
    categoryBreadcrumb: it.categoryBreadcrumb, photoUrls: it.photoUrls || [],
    // S-EXT-VINTED-CATEGORY-MAP (2026-10-04): exact Vinted leaf resolved by the backend
    // (vintedCategoryResolver.ts). fas-vinted.js reads these from the queue item; null/undefined when no
    // safe mapping exists, in which case the content script falls back to its own category search unchanged.
    vintedCategoryId: it.vintedCategoryId, vintedCategoryPath: it.vintedCategoryPath,
    vintedCategorySource: it.vintedCategorySource,
    // S-EXT-CATEGORY-MAPS (2026-10-05): exact Poshmark/Mercari/Grailed/Craigslist leaves resolved by the backend
    // (<platform>CategoryResolver.ts via marketplaceCategoryFields). Each content script reads its own three fields;
    // null/undefined when no safe mapping exists, in which case it falls back to its own category search unchanged.
    poshmarkCategoryId: it.poshmarkCategoryId, poshmarkCategoryPath: it.poshmarkCategoryPath,
    poshmarkCategorySource: it.poshmarkCategorySource,
    mercariCategoryId: it.mercariCategoryId, mercariCategoryPath: it.mercariCategoryPath,
    mercariCategorySource: it.mercariCategorySource,
    grailedCategoryId: it.grailedCategoryId, grailedCategoryPath: it.grailedCategoryPath,
    grailedCategorySource: it.grailedCategorySource,
    craigslistCategoryId: it.craigslistCategoryId, craigslistCategoryPath: it.craigslistCategoryPath,
    craigslistCategorySource: it.craigslistCategorySource,
    packageWeightOz: it.packageWeightOz, aiPackageWeightOz: it.aiPackageWeightOz,
    poshmarkLabel: it.poshmarkLabel, // 1.0.71: server-computed Poshmark label deduction (fas-poshmark.js shows it while filling)
    // S-EXT-MERCARI-BATCH-8 (2026-08-23): package dims now flow through, same pattern as bestOfferAutoAcceptAmt
    packageLengthIn: it.packageLengthIn, packageWidthIn: it.packageWidthIn, packageHeightIn: it.packageHeightIn,
    // BUG FIX 2026-09-28 (real root cause of Patrick's "still no shipping cost given" report,
    // and separately of the $100-shipping-cap price bump never showing up since it shipped
    // 2026-09-17): fas-vinted.js reads item.vintedPrice/item.vintedShippingNote (shipping-cap
    // price bump) and item.vintedDomesticShippingUsd (custom-shipping-price field) directly off
    // the queue item this function builds for chrome.storage.local.fasVintedQueue -- but this
    // field whitelist never forwarded any of the three, so fas-vinted.js always saw them as
    // undefined regardless of what extensionController.ts computed server-side. This was NOT a
    // package-confirmation issue -- confirmed live 2026-09-28 that GET /api/extension/items
    // returned vintedDomesticShippingUsd: 42.79 for a real, organizer-confirmed-package item at
    // the exact same moment the content script's own item object had it as undefined. My earlier
    // same-day explanation to Patrick (that the field was correctly blank because the package
    // wasn't organizer-confirmed) was wrong -- I never checked whether this whitelist forwarded
    // the field at all, and should have before asserting a root cause.
    vintedPrice: it.vintedPrice, vintedShippingNote: it.vintedShippingNote,
    vintedDomesticShippingUsd: it.vintedDomesticShippingUsd,
    shippingOverride: it.shippingOverride,
    localPickupOnly: it.localPickupOnly === true, // S-VINTED-PICKUP-ONLY: raw organizer flag (fas-vinted.js refuses these)
    // 1.0.78: the organizer ticked this item while it showed "Already on Vinted", so fas-vinted.js fills it as asked
    // instead of skipping it as a duplicate.
    vintedPostAgain: ch === 'vinted' && vintedLiveOnVinted(it),
    allowBestOffer: it.allowBestOffer, bestOfferMinimumAmt: it.bestOfferMinimumAmt,
    // S-EXT-MERCARI-BATCH-4 (2026-08-23, Patrick-directed): bestOfferAutoAcceptAmt now flows
    // through too -- Patrick's explicit direction is that this should be the DEFAULT Smart
    // Pricing floor source (fas-mercari.js/fas-grailed.js), ahead of the 25%-of-price fallback.
    bestOfferAutoAcceptAmt: it.bestOfferAutoAcceptAmt,
    // S-EXT-BATCH (2026-08-20, Patrick-directed): Grailed's Smart Pricing floor price needs a
    // real computed default (item.bestOfferMinimumAmt if set, else price * (1 - pct/100)) instead
    // of being left blank -- mirrors how Facebook's Best Offer minimum is already derived in
    // fas-content.js. ORGANIZER is the module-level object already populated in load() from this
    // same /extension/items response's top-level `organizer` field (see ORGANIZER = ... above) --
    // no new fetch needed, just reading a field that was already on hand.
    defaultBestOfferDeclinePct: (ORGANIZER && ORGANIZER.defaultBestOfferDeclinePct) || null,
    // 2026-08-18: brand/size/color/material passthrough -- fas-poshmark.js/fas-mercari.js/
    // fas-vinted.js/fas-grailed.js all reference these; previously always undefined since this
    // map never included them even though getExtensionItems now returns them. Same
    // never-invent rule as the location fields below: absent stays undefined, human fills it.
    brand: it.brand, size: it.size, color: it.color, material: it.material,
    // Location passthrough (Craigslist geographic_area + postal). Whatever the backend supplies
    // flows through; absent fields stay undefined and fas-craigslist.js simply leaves the
    // corresponding field for the human to complete -- it never invents a city or ZIP.
    city: it.city, geographicArea: it.geographicArea, saleCity: it.saleCity,
    postal: it.postal, postalCode: it.postalCode, zip: it.zip, saleZip: it.saleZip,
    // 2026-08-06: Craigslist geoverify-step street address ("add map" screen's #xstreet0) --
    // same never-invent passthrough as the other location fields above.
    saleAddress: it.saleAddress,
    // 2026-08-06: Craigslist reply-option email -- the organizer's own account email
    // (data we already have), same "fill what we already have, invent nothing" rule.
    email: (ORGANIZER && ORGANIZER.email) || null
  }));
  if (!queue.length) return false;
  if (currentChannel() === 'craigslist') {
    // Background stores the Craigslist queue AND opens post.craigslist.org; fas-craigslist.js
    // picks the item up on load. Facebook behavior below is unchanged.
    // autoPublish (2026-08-06): same shared #autoPublish checkbox as the FB flow below.
    const autoPublish = $('autoPublish').checked;
    await send({ type: 'setCraigslistQueue', queue, autoPublish });
    window.close();
    return true;
  }
  if (currentChannel() === 'gumtree_au') {
    // ADR-102 (2026-08-09): Background stores the queue AND opens the Gumtree AU post-ad page;
    // fas-gumtree-au.js picks the item up on load. No autoPublish param -- that flow is
    // manual-assist only, there's nothing to auto-publish yet.
    await send({ type: 'setGumtreeAuQueue', queue });
    window.close();
    return true;
  }
  // (2026-08-22, S-EXT-AUTOPUBLISH-POLICY) Vinted has no autoPublish param -- real ban-risk
  // carve-out, see fas-vinted.js's file header. CODE-ONLY: none of these four channels has been
  // tested against a live account.
  if (currentChannel() === 'vinted') {
    await send({ type: 'setVintedQueue', queue });
    window.close();
    return true;
  }
  // REVERSED 2026-09-22 (S-EXT-MERCARI-NO-AUTOPUBLISH, per claude_docs/architecture/
  // marketplace-ban-risk-playbook.md Part 4/Mercari): Mercari now has no autoPublish param
  // either -- same carve-out as Vinted above. Mercari's own Prohibited Conduct policy explicitly
  // bans automated posting tools and its Safety Guidelines separately bar third-party account
  // access. See fas-mercari.js's file header.
  if (currentChannel() === 'mercari') {
    await send({ type: 'setMercariQueue', queue });
    window.close();
    return true;
  }
  // Poshmark/Grailed still thread the shared #autoPublish checkbox through, same as Craigslist
  // above -- corrected 2026-08-22, see each content script's file header. Mercari removed from
  // this map 2026-09-22 -- see the Mercari-specific branch above.
  const AUTOPUBLISH_CHANNEL_MSG = { poshmark: 'setPoshmarkQueue', grailed: 'setGrailedQueue' };
  if (AUTOPUBLISH_CHANNEL_MSG[currentChannel()]) {
    const autoPublish = $('autoPublish').checked;
    await send({ type: AUTOPUBLISH_CHANNEL_MSG[currentChannel()], queue, autoPublish });
    window.close();
    return true;
  }
  const autoPublish = $('autoPublish').checked;
  // 1.0.90: the worker opens the Facebook tab itself and records it as the queue's tab (same as Poshmark/Grailed), so a second
  // create tab never fills and publishes the same item.
  await send({ type: 'setQueue', queue, autoPublish, openTab: true });
  window.close();
  return true;
}

function esc(s) { return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// (#596 Guild/XP Toolbar Tie-In) Small retention hook -- surfaces the logged-in user's
// Explorer's Guild rank + XP progress right in the toolbar popup, reusing the existing
// authenticated GET /api/xp/profile data (via background.js's new 'getGuildXp' message).
// Best-effort only: any failure here silently leaves the bar hidden and never blocks or
// errors the item-listing flow, which is the popup's actual job.
async function loadGuildXp() {
  try {
    const r = await send({ type: 'getGuildXp' });
    if (r && r.ok && r.data) renderGuildXp(r.data);
  } catch (e) { /* best-effort -- guild bar just stays hidden */ }
}

function renderGuildXp(p) {
  if (!p || !p.explorerRank) return;
  const meta = GUILD_RANK_META[p.explorerRank] || GUILD_RANK_META.INITIATE;
  $('guildEmoji').textContent = meta.emoji;
  $('guildRankLabel').textContent = meta.label;

  const rp = p.rankProgress || {};
  const fill = $('guildXpFill');
  const text = $('guildXpText');
  const guildXp = p.guildXp || 0;

  if (rp.nextRank && rp.nextRankXp != null) {
    const nextMeta = GUILD_RANK_META[rp.nextRank];
    const span = rp.nextRankXp - meta.floor;
    const into = guildXp - meta.floor;
    const pct = span > 0 ? Math.max(0, Math.min(100, Math.round((into / span) * 100))) : 100;
    fill.style.width = pct + '%';
    text.textContent = guildXp + ' / ' + rp.nextRankXp + ' XP to ' + (nextMeta ? nextMeta.label : rp.nextRank);
  } else {
    // Already at Grandmaster -- no next rank to progress toward.
    fill.style.width = '100%';
    text.textContent = guildXp + ' XP \u00b7 Max rank';
  }

  // (#586 Guild/XP Toolbar Tie-In) Hunt Pass status -- huntPassActive/huntPassExpiry come back
  // on the same GET /api/xp/profile payload (packages/backend/src/services/xpService.ts
  // getUserXpProfile), no extra request needed. Shown plainly either way (active w/ expiry, or
  // not active) rather than hidden when inactive, per spec.
  const hp = $('guildHuntPass');
  if (hp) {
    if (p.huntPassActive) {
      let expiryText = '';
      if (p.huntPassExpiry) {
        const d = new Date(p.huntPassExpiry);
        if (!isNaN(d.getTime())) {
          expiryText = ' \u00b7 expires ' + d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        }
      }
      hp.textContent = '\ud83c\udf9f\ufe0f Hunt Pass active' + expiryText;
      hp.className = 'guildHuntPass active';
    } else {
      hp.textContent = 'Hunt Pass: not active';
      hp.className = 'guildHuntPass';
    }
  }

  $('guildBar').hidden = false;
}

// Live-refresh (2026-08-29 fix, popup stale-LISTED-badge bug -- Patrick's live auto-publish
// testing report): load() above only ever fetches ITEMS once, and nothing else in this file
// re-fetches or re-renders afterward -- no chrome.storage.onChanged listener, no polling, no
// visibility-change handler existed before this. If the popup stays open through an
// auto-publish run (normal for an organizer watching their queue), LISTED badges and the
// "available to list" filter (currentListedFlag/render above) never reflect items that get
// marked listed while the popup is open; closing and reopening re-runs load() and shows correct
// state, but that's not a fix for someone actively watching a run. This watches the same
// chrome.storage.local queue-index keys background.js already writes on every queue advance
// (setXQueue/advanceXQueue -- see QUEUE_STORAGE_KEYS above for Poshmark/Mercari/Vinted/Grailed,
// plus Craigslist's fasCraigslistIndex and Gumtree Australia's fasGumtreeAuIndex, both written
// the same way) and the auto-publish reporting reliability net's fasAutoPublishReportedKey
// (background.js's "Auto-publish reporting reliability net" block), and re-fetches + re-renders
// the item list whenever any of them change -- purely additive, load()'s own one-shot call at
// the bottom of this file is untouched.
const LIVE_REFRESH_STORAGE_KEYS = [
  'fasPoshmarkIndex', 'fasMercariIndex', 'fasVintedIndex', 'fasGrailedIndex',
  'fasCraigslistIndex', 'fasGumtreeAuIndex', 'fasAutoPublishReportedKey'
];
const LIVE_REFRESH_DEBOUNCE_MS = 4000; // throttle: at most one refresh per this window, even if several keys change in a burst
let liveRefreshInFlight = false;
let liveRefreshLastRunAt = 0;
let liveRefreshPendingTimer = null;

// Re-fetches items directly (does NOT call load()) so a background refresh never re-triggers
// load()'s one-time setup -- re-wiring onchange handlers, re-fetching guild XP, re-reading the
// auto-remove/auto-renew settings -- and never flashes the "Loading your FindA.Sale
// inventory…" status text over an already-open item list.
async function liveRefreshItems() {
  if (liveRefreshInFlight) return;
  liveRefreshInFlight = true;
  console.log('[FAS popup] storage change detected, refreshing item list');
  try {
    const r = await send({ type: 'getItems' });
    if (!r || !r.ok) return; // best-effort -- a failed background refresh just leaves the last-known state showing
    const newItems = (r.data && r.data.items) || [];
    const newOrganizer = (r.data && r.data.organizer) || null;
    // Preserve any in-progress selection across the refresh -- an organizer mid-way through
    // picking items for a manual "Post to" action should never have their picks silently wiped
    // out from under them by a background refresh. Re-add previously-selected IDs that still
    // exist in the fresh ITEMS array; drop ones that don't (e.g. sold/removed elsewhere).
    const previouslySelected = new Set(selected);
    ITEMS = newItems;
    ORGANIZER = newOrganizer;
    selected.clear();
    const currentIds = new Set(ITEMS.map((it) => it.id));
    previouslySelected.forEach((id) => { if (currentIds.has(id)) selected.add(id); });
    // Only re-render if the popup has already finished its initial load and is showing the item
    // list -- if load() hasn't gotten there yet (still on the sign-in/loading/no-items status
    // screen), let it finish on its own rather than fighting over the DOM mid-load.
    if ($('controls') && !$('controls').hidden) render();
  } finally {
    liveRefreshInFlight = false;
  }
}

function scheduleLiveRefresh() {
  const now = Date.now();
  const elapsed = now - liveRefreshLastRunAt;
  if (elapsed >= LIVE_REFRESH_DEBOUNCE_MS) {
    liveRefreshLastRunAt = now;
    liveRefreshItems();
    return;
  }
  if (liveRefreshPendingTimer) return; // a trailing refresh is already scheduled for this burst of changes
  liveRefreshPendingTimer = setTimeout(() => {
    liveRefreshPendingTimer = null;
    liveRefreshLastRunAt = Date.now();
    liveRefreshItems();
  }, LIVE_REFRESH_DEBOUNCE_MS - elapsed);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (!LIVE_REFRESH_STORAGE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(changes, k))) return;
  scheduleLiveRefresh();
});

$('guildBar').onclick = () => chrome.tabs.create({ url: 'https://finda.sale/shopper/guild-primer' });

load();

// 2026-10-20: A- / A+ scale the whole popup (CSS zoom on <body> via --z). Chrome caps a popup at 800x600, so the body's max-height
// shrinks as the zoom grows (see popup.css). The chosen step is remembered in localStorage; a failure there just means it resets.
(function initPopupZoom() {
  const STEPS = [0.85, 1, 1.15, 1.3, 1.5];
  let idx = 1;
  try { const s = Number(localStorage.getItem('fasPopupZoomIdx')); if (s >= 0 && s < STEPS.length && isFinite(s)) idx = s; } catch (e) {}
  function apply() {
    document.documentElement.style.setProperty('--z', String(STEPS[idx]));
    const out = document.getElementById('zoomOut'), inn = document.getElementById('zoomIn');
    if (out) out.disabled = idx === 0;
    if (inn) inn.disabled = idx === STEPS.length - 1;
    try { localStorage.setItem('fasPopupZoomIdx', String(idx)); } catch (e) {}
  }
  function wire() {
    const out = document.getElementById('zoomOut'), inn = document.getElementById('zoomIn');
    if (out) out.onclick = () => { if (idx > 0) { idx--; apply(); } };
    if (inn) inn.onclick = () => { if (idx < STEPS.length - 1) { idx++; apply(); } };
    apply();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire); else wire();
})();
