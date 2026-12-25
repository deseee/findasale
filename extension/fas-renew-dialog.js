/* FindA.Sale -- Facebook's "Renew listings" screen (marketplace/selling/renew_listings): one page with a Renew button per
 * listing. Presses Renew only for items FindA.Sale says are due, only when exactly one row carries that exact title, and
 * only with a server permit. The screen also offers listings for items already sold; those are never pressed. If the
 * screen does not look as expected nothing is clicked, and the background falls back to the selling page per item.
 */
(function () {
  const SEL = window.__FAS_SEL__;
  if (!SEL) return;
  if (!/^\/marketplace\/selling\/renew_listings/.test(window.location.pathname || '')) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = async (msg) => { try { return await chrome.runtime.sendMessage(msg); } catch (e) { return null; } };
  const stopped = () => !!(window.__FAS_FB_SAFETY__ && window.__FAS_FB_SAFETY__.check());

  async function until(getter, timeout) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const v = getter();
      if (v) return v;
      if (Date.now() >= deadline) return null;
      await sleep(250);
    }
  }
  function findDialog() {
    return Array.from(document.querySelectorAll('[role="dialog"]')).find((d) => SEL.norm(d.textContent).indexOf('renew listings') !== -1) || null;
  }
  const isRenewButton = (el) => SEL.norm(el.getAttribute('aria-label') || el.textContent) === 'renew';
  function renewButtons(root) {
    return Array.from(root.querySelectorAll('[role="button"], button')).filter(isRenewButton);
  }
  // The row of a button: the largest block around it that holds no other Renew button.
  function rowOf(button, dialog) {
    let row = button;
    while (row.parentElement && row.parentElement !== dialog && renewButtons(row.parentElement).length === 1) row = row.parentElement;
    return row;
  }
  function rowsFor(dialog, title) {
    return renewButtons(dialog).map((button) => ({ button, row: rowOf(button, dialog) })).filter((r) =>
      Array.from(r.row.querySelectorAll('*')).some((el) => !el.children.length && SEL.titleIs(el.textContent, title)));
  }
  // The list loads more rows as it scrolls.
  async function loadAllRows(dialog) {
    let count = -1;
    let stable = 0; // one unchanged step is not the end: rows can take seconds to arrive
    for (let i = 0; i < 400 && stable < 6; i++) {
      const now = renewButtons(dialog).length;
      stable = now === count ? stable + 1 : 0;
      count = now;
      for (const el of Array.from(dialog.querySelectorAll('*'))) {
        if (el.scrollHeight > el.clientHeight + 20) el.scrollTop = el.scrollHeight;
      }
      await sleep(1500);
    }
  }
  function toasts() {
    return Array.from(document.querySelectorAll('*')).filter((el) => !el.children.length && /your listing has been renewed/i.test(el.textContent || ''));
  }

  async function permit(item) {
    let r = null;
    for (let i = 0; i < 20; i++) {
      r = await send({ type: 'fasConfirmRemoval', platform: 'RENEWAL', itemId: item.id });
      if (!r || r.error !== 'wait') break;
      await sleep(Math.max(1000, r.waitMs || 0) + Math.random() * 2000);
    }
    if (r && r.ok === true) return 'yes';
    return r && r.error === 'skip' ? 'skip' : 'stop';
  }

  async function fail(item, reason) {
    console.log('[FindA.Sale] Renewal skipped for "' + item.title + '": ' + reason);
    await send({ type: 'reportRenewalFailed', itemId: item.id, reason: reason });
    await send({ type: 'renewDialogItemDone', itemId: item.id });
  }

  async function renewOne(item, dialog) {
    let rows = rowsFor(dialog, item.title);
    if (!rows.length) return 'left'; // not on this screen: the selling page handles it
    if (rows.length > 1) { await fail(item, 'More than one row on the renew screen has this title.'); return 'done'; }
    const may = await permit(item);
    if (may === 'stop') return 'stop';
    if (may === 'skip') { await send({ type: 'renewDialogItemDone', itemId: item.id }); return 'done'; }
    if (stopped()) return 'stop';
    // The list may have re-drawn while waiting.
    rows = rowsFor(findDialog() || dialog, item.title);
    if (rows.length !== 1) { await fail(item, 'The row for this title changed before it could be pressed.'); return 'done'; }
    const before = toasts();
    const row = rows[0];
    await SEL.realClick(row.button);
    const ok = await until(() => (toasts().some((t) => before.indexOf(t) === -1) || !row.button.isConnected || !isRenewButton(row.button)) ? true : null, 8000);
    if (stopped()) return 'stop';
    if (!ok) { await fail(item, 'Pressed Renew on the renew screen but saw no confirmation.'); return 'done'; }
    await send({ type: 'markListed', itemId: item.id, remoteListingId: null, platform: 'FACEBOOK' });
    await send({ type: 'renewDialogItemDone', itemId: item.id });
    return 'done';
  }

  async function start() {
    await sleep(1500);
    if (stopped()) return;
    const paused = await send({ type: 'getPausedMarketplaces' });
    if (!paused || !Array.isArray(paused.paused) || paused.paused.indexOf('FACEBOOK') !== -1) return;
    const list = await send({ type: 'getRenewalDialogList' });
    if (!list || !list.own) return; // the organizer's own visit: leave it alone
    const items = list.items || [];
    const dialog = items.length ? await until(findDialog, 12000) : null;
    if (dialog) {
      await loadAllRows(dialog);
      const counts = new Map();
      items.forEach((i) => counts.set(SEL.norm(i.title), (counts.get(SEL.norm(i.title)) || 0) + 1));
      for (const item of items) {
        if (counts.get(SEL.norm(item.title)) > 1) { await fail(item, 'Two listings due for renewal share this title.'); continue; }
        if ((await renewOne(item, findDialog() || dialog)) === 'stop') return;
      }
    }
    await send({ type: 'renewDialogFinished' });
  }

  start();
})();
