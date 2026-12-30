// PR 135: a return from the receipt to the seller's answer and back, seen by the shopper, the seller and a stranger.
const fs = require('fs');
const path = require('path');
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
const { db, OUT, BASE, H, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call, overflow, expected } = L;
L.VIEWS.desk.width = 1440;
expected.push(/^500 GET \/api\/geocode\?/);
const mails = (to, re) => { try { return fs.readFileSync(path.join(OUT, 'mails.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((m) => [].concat(m.to).join().includes(to) && re.test(m.subject)); } catch { return []; } };
const flat = (s) => s.replace(/[\u00a0\u202f]/g, ' ').replace(/\s*\n+\s*/g, ' | ');
const MODAL = '[aria-labelledby="return-request-modal-title"]';
const RECEIPTS = '/shopper/history?view=receipts';
const card = (page, title) => page.locator('div.shadow-sm').filter({ hasText: title }).filter({ hasText: 'Receipt' }).last();
const ask = (page, title) => card(page, title).getByRole('button', { name: 'Request Return' });
const buyId = (key, n) => `qa-rtbuy-${key}${n}`;
const rows = (key, n) => db.returnRequest.findMany({ where: { purchaseId: buyId(key, n) }, orderBy: { id: 'asc' } });
const toasts = (page) => page.locator('div.fixed.right-4 > div').allInnerTexts().then((a) => a.map((x) => flat(x).replace(' | ×', '')));
/** The pop-up at the top right that says `want`: its words at 4.5:1, its × at 3:1. */
async function toastReads(page, want, kind, tag) {
  const t = page.locator('div.fixed.right-4 > div').filter({ hasText: want }).last();
  await t.waitFor({ timeout: 8000 }); await t.evaluate((e) => { document.querySelectorAll('[data-qa-toast]').forEach((x) => x.removeAttribute('data-qa-toast')); e.setAttribute('data-qa-toast', ''); });
  const c = await L.contrast(page, '[data-qa-toast]'), words = c.find((x) => want.test(x.s)), x = c.find((y) => y.s === '×');
  check('M1', `the ${kind} pop-up can be read ${tag}`, !!words && words.ratio >= 4.5 && x?.ratio >= 3, `"${words?.s}" ${words?.ratio}:1 ; × ${x?.ratio}:1 [${words?.cls || ''}]`);
  await L.pix(page, `M1-toast-${kind}-${tag}`);
}
/** Payouts: the Net figure of every row (and its heading) is whole: inside the table's window, not under the Action column. */
async function netColumn(page, tag, price = '12480.50') {
  for (const width of tag.startsWith('desk') ? [1440, 1024, 768, 640] : [390, 360]) {
    await page.setViewportSize({ width, height: page.viewportSize().height }); await page.waitForTimeout(400);
    const r = await page.evaluate(() => {
      const table = [...document.querySelectorAll('table')].find((t) => /Net/.test(t.tHead?.innerText)), box = table.parentElement, out = [];
      const at = [...table.tHead.rows[0].cells].findIndex((c) => c.innerText.trim() === 'Net');
      for (const row of [table.tHead.rows[0], ...table.tBodies[0].rows]) {
        const net = row.cells[at], action = row.cells[at + 1]; if (!net || !action) continue;
        net.scrollIntoView({ block: 'center' });
        const g = document.createRange(); g.selectNodeContents(net); const n = g.getBoundingClientRect(), a = action.getBoundingClientRect(), b = box.getBoundingClientRect();
        const hit = [n.left + 1, n.right - 1].every((x) => net.contains(document.elementFromPoint(x, n.top + n.height / 2)));
        const item = row.cells[0].getBoundingClientRect();
        out.push({ item: row.cells[0].innerText.slice(0, 22), net: net.innerText.trim(), room: Math.round(a.left - n.right), hit, inside: n.left >= Math.max(0, b.left) && a.right <= Math.min(innerWidth, b.right) + 1, itemWide: Math.round(item.width) });
      }
      return { out, slides: box.scrollWidth - box.clientWidth, title: [...table.querySelectorAll('td[title]')].find((e) => /Grand Piano/.test(e.title))?.title.length };
    });
    const bad = r.out.filter((o) => !o.hit || !o.inside || o.room < 0), piano = r.out.find((o) => /Grand Piano/.test(o.item));
    check('P1', `Payouts: every Net figure is whole beside the Action column, dearest item ${price} dollars, at ${width} ${tag}`, r.out.length > 8 && !bad.length && !!piano && /^\$[\d,]+\.\d\d$/.test(piano.net) && !(await overflow(page)), `${r.out.length} rows ; piano ${JSON.stringify(piano)} ; the table slides ${r.slides}px ; ${bad.map((b) => JSON.stringify(b)).join(' ')}`);
    await L.pix(page, `P1-payouts-net-${width}-price-${price.split('.')[0]}-${tag}`, page.locator('tr').filter({ hasText: 'Grand Piano' }).filter({ visible: true }).first());
  }
  await page.setViewportSize(L.VIEWS[tag.split('-')[0]]); await page.waitForTimeout(300);
}
const inDetroit = (ms, o) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Detroit', ...o }).replace(/[\u00a0\u202f]/g, ' ');
async function watched(ctx, url) {
  const page = await ctx.newPage(); L.watch(page, ctx.tag); await W.listen(page); page.sent = [];
  page.on('response', (r) => { const q = r.request(); if (/\/api\/returns/.test(r.url()) && q.method() !== 'GET') page.sent.push(`${q.method()} ${r.status()}`); });
  await open(ctx, url, { page }); return page;
}
const receipts = async (ctx, n) => { const p = await watched(ctx, RECEIPTS); await card(p, `Oak Rocking Chair ${n}`).waitFor({ timeout: 25000 }); await settle(p); return p; };
/** The money and everything else of the purchases, and the sold items: nothing of it may change by a request or an answer. */
const money = async (n) => JSON.stringify([await db.purchase.findMany({ where: { id: { startsWith: 'qa-rtbuy-', endsWith: String(n) } }, orderBy: { id: 'asc' } }), (await db.item.findMany({ where: { id: { startsWith: 'qa-rt-', endsWith: String(n) } }, orderBy: { id: 'asc' }, select: { id: true, status: true, price: true } }))]);
const badge = async (page) => { const l = page.getByRole('link', { name: /^Orders/ }).filter({ visible: true }).first(); await l.waitFor({ timeout: 20000 }); return Number((await l.innerText()).match(/\d+/)?.[0] || 0); };
const bellOf = (page) => page.getByRole('button', { name: 'Notifications', exact: true }).filter({ visible: true }).first();
const unread = async (page) => Number((await bellOf(page).innerText()).trim() || 0);
async function openBell(page) { await bellOf(page).click(); await page.getByRole('heading', { name: 'Notifications', exact: true }).filter({ visible: true }).first().waitFor(); await settle(page, 600); }
async function send(page, reason) {
  await page.locator('#reason').fill(reason);
  await page.getByRole('button', { name: 'Submit Return' }).click();
  await page.waitForTimeout(200); await page.waitForFunction(() => !/Submitting\.\.\./.test(document.body.innerText), null, { timeout: 20000 }); await page.waitForTimeout(500);
  return flat(await page.locator(MODAL).innerText());
}

/* ---------- the shopper asks ---------- */
async function shopperAsks(ctx, n, tag) {
  const chair = `Oak Rocking Chair ${n}`, vase = `Blue Glass Vase ${n}`, brass = `Brass Candle Holders ${n}`;
  await step('R1', `return of a single item ${tag}`, async () => {
    const page = await receipts(ctx, n), tab2 = await receipts(ctx, n), staleTab = await receipts(ctx, n);
    const sale = await db.sale.findUnique({ where: { id: `cqartopen${n}`.padEnd(25, '0') } });
    const want = inDetroit(sale.endDate.getTime() + 48 * H, { dateStyle: 'medium', timeStyle: 'short' });
    const before = flat(await card(page, chair).innerText());
    check('R1', `the receipt offers the return and says until when ${tag}`, (await ask(page, chair).count()) === 1 && before.includes(`You can ask until ${want}.`), `${before.match(/You can ask until[^|]*/)?.[0]} ; wanted ${want}`);
    await shoot(page, `R1-receipt-${tag}`, { full: false, at: card(page, chair) });
    await ask(page, chair).click(); await page.locator(MODAL).waitFor();
    const y = await page.locator('#return-item').count();
    const cs = (await L.contrast(page, MODAL)).find((c) => c.s === 'Submit Return');
    check('R2', `Submit Return can be read, no item list for a single item ${tag}`, cs.ratio >= 4.5 && y === 0, `${cs.ratio}:1`);
    const told = await send(page, 'One leg is loose.\nThe <b>seat</b> is cracked too.');
    check('R3', `the window says that the request was sent, to whom and what comes next ${tag}`, told.startsWith('Return request sent') && told.includes(`Selma Seller ${n} Sales has your request to return ${chair}`) && /answer by email and in your notifications/.test(told), told);
    check('R3', `the button to go on has the focus ${tag}`, await page.evaluate(() => document.activeElement?.innerText === 'Done'));
    await L.readable(page, 'R3', `the confirmation can be read ${tag}`, MODAL, [/^Return request sent/, /^Done/]);
    await shoot(page, `R3-confirmation-${tag}`, { full: false });
    await page.getByRole('button', { name: 'Done' }).click(); await settle(page);
    const c1 = flat(await card(page, chair).innerText());
    check('R4', `the receipt says "Return requested" at once, without a button ${tag}`, /Return requested \(/.test(c1) && (await ask(page, chair).count()) === 0 && (await page.getByRole('button', { name: 'Returns (1)' }).count()) === 1, c1);
    await page.reload(); await card(page, chair).waitFor(); await settle(page);
    const c2 = flat(await card(page, chair).innerText()), kept = await rows('one', n);
    check('R4', `and still after a reload, one row stored ${tag}`, /Return requested \(/.test(c2) && (await ask(page, chair).count()) === 0 && kept.length === 1 && kept[0].reason === 'One leg is loose.\nThe <b>seat</b> is cracked too.', `rows ${kept.length}`);
    await shoot(page, `R4-requested-${tag}`, { full: false, at: page.getByText(/^Return requested/).first() });
    await L.readable(page, 'R4', `the receipt card can be read ${tag}`, 'div.shadow-sm', [/^Return requested/]);
    // A second tab that was open all the time.
    if (await ask(tab2, chair).count()) {
      await ask(tab2, chair).click(); const no = await send(tab2, 'Asking from another tab.');
      check('R5', `a tab from before: refused in plain words, still one row ${tag}`, /You have already asked to return this purchase\. The seller has your request\./.test(no) && (await rows('one', n)).length === 1, no);
      await shoot(tab2, `R5-already-asked-${tag}`, { full: false });
      await tab2.getByRole('button', { name: 'Cancel' }).click(); await settle(tab2);
      check('R5', `after that the old tab shows the request too ${tag}`, /Return requested/.test(await card(tab2, chair).innerText()));
    } else check('R5n', `the second tab had updated itself ${tag}`, null, flat(await card(tab2, chair).innerText()));
    // The window closes while the page is open.
    const jug = `Painted Milk Jug ${n}`, ended = new Date(Date.now() - 49 * H);
    await db.sale.update({ where: { id: `cqartstale${n}`.padEnd(25, '0') }, data: { endDate: ended, startDate: new Date(ended - 24 * H) } });
    await db.purchase.update({ where: { id: buyId('stale', n) }, data: { createdAt: new Date(ended - 5 * H) } });
    await ask(staleTab, jug).click(); const shut = await send(staleTab, 'The handle is glued.'), day = inDetroit(ended.getTime() + 48 * H, { dateStyle: 'long' });
    check('R6', `the window closed meanwhile: refused with the closing date, nothing stored ${tag}`, shut.includes(`The return window for this purchase closed on ${day}.`) && /Report Issue/.test(shut) && (await rows('stale', n)).length === 0, shut);
    await L.readable(staleTab, 'R6', `the refusal can be read ${tag}`, '#reason-error', [/return window/]);
    await shoot(staleTab, `R6-window-closed-${tag}`, { full: false });
    await staleTab.getByRole('button', { name: 'Cancel' }).click(); await settle(staleTab);
    check('R6', `and the button is gone afterwards ${tag}`, (await ask(staleTab, jug).count()) === 0);
    await tab2.close(); await staleTab.close(); await page.close();
  });
  await step('R7', `return of one item of several ${tag}`, async () => {
    const page = await receipts(ctx, n);
    await ask(page, vase).click(); await page.locator(MODAL).waitFor();
    const options = await page.locator('#return-item option').allInnerTexts(), box = await page.locator(MODAL).boundingBox();
    check('R7', `a receipt of three items asks which one ${tag}`, options.length === 3 && options.includes(brass) && box.x >= 0 && box.x + box.width <= page.viewportSize().width && !(await overflow(page)), options.join(' | '));
    await page.locator('#return-item').selectOption({ label: brass });
    await L.readable(page, 'R7', `the window with the list can be read ${tag}`, MODAL, [/Item to return/, /Submit Return/]);
    await shoot(page, `R7-which-item-${tag}`, { full: false });
    const told = await send(page, 'One holder is bent.');
    check('R7', `the confirmation names the chosen item ${tag}`, told.includes(`has your request to return ${brass}`), told);
    await page.getByRole('button', { name: 'Done' }).click(); await page.reload(); await card(page, vase).waitFor(); await settle(page);
    const c = flat(await card(page, vase).innerText());
    check('R8', `only that item is marked, the other two can still be returned ${tag}`, c.includes(`Return requested: ${brass}`) && (await ask(page, vase).count()) === 1 && (await rows('brass', n)).length === 1 && !(await rows('vase', n)).length && !(await rows('linen', n)).length, c);
    await ask(page, vase).click(); await page.locator(MODAL).waitFor();
    check('R8', `the list now has the other two ${tag}`, (await page.locator('#return-item option').allInnerTexts()).length === 2 && !(await page.locator('#return-item option').allInnerTexts()).includes(brass));
    // Two quick presses on Submit.
    await page.locator('#return-item').selectOption(buyId('linen', n)); await page.locator('#reason').fill('Two napkins are missing.');
    await page.getByRole('button', { name: 'Submit Return' }).dblclick(); await page.waitForTimeout(1500);
    const linen = await rows('linen', n);
    check('R8', `a double press stores one request ${tag}`, linen.length === 1 && /Return request sent/.test(await page.locator(MODAL).innerText()), `rows ${linen.length} ; ${page.sent.join(', ')}`);
    await page.getByRole('button', { name: 'Done' }).click(); await settle(page);
    await shoot(page, `R8-two-of-three-${tag}`, { full: false, at: page.getByText(`Return requested: ${brass}`) });
    await page.getByRole('button', { name: /^Returns \(/ }).click(); await page.waitForTimeout(500);
    const t = flat(await text(page));
    check('R9', `the Returns tab has all three as requested ${tag}`, /Returns \(3\)/.test(t) && (t.match(/Return requested/g) || []).length === 3 && t.includes('The <b>seat</b> is cracked too.') && t.includes('Two napkins are missing.'), t.match(/Returns \(\d+\)/)?.[0]);
    await shoot(page, `R9-returns-tab-${tag}`, { full: false, at: page.getByText('Return requested').first() });
    await page.close();
  });
  await step('R10', `what can and cannot be returned ${tag}`, async () => {
    const page = await receipts(ctx, n);
    const sale = async (k) => db.sale.findUnique({ where: { id: `cqart${k}${n}`.padEnd(25, '0') } }), bought = async (k) => (await db.purchase.findUnique({ where: { id: buyId(k, n) } })).createdAt.getTime();
    const no = async (title, words, name) => { const c = flat(await card(page, title).innerText()); check('R10', `${name}: no button, the reason is on the receipt ${tag}`, (await ask(page, title).count()) === 0 && c.includes(words), `${c.match(/The return window[^|]*|We cannot reach[^|]*/)?.[0]} ; wanted ${words}`); };
    const yes = async (title, until, name) => { const c = flat(await card(page, title).innerText()), w = `You can ask until ${inDetroit(until, { dateStyle: 'medium', timeStyle: 'short' })}.`; check('R10', `${name}: the button is offered, with its deadline ${tag}`, (await ask(page, title).count()) === 1 && c.includes(w), `${c.match(/You can ask until[^|]*/)?.[0]} ; wanted ${w}`); };
    const day = (ms) => `The return window for this purchase closed on ${inDetroit(ms, { dateStyle: 'long' })}.`;
    await no(`Walnut Bookcase ${n}`, day((await sale('over')).endDate.getTime() + 48 * H), 'sale ended ten days ago');
    await shoot(page, `R10-old-purchase-${tag}`, { full: false, at: card(page, `Walnut Bookcase ${n}`) });
    await yes(`Shop Teapot ${n}`, (await bought('today')) + 30 * 24 * H, 'always-open storefront, bought today');
    await shoot(page, `R10-storefront-today-${tag}`, { full: false, at: card(page, `Shop Teapot ${n}`) });
    await yes(`Shop Mirror ${n}`, (await bought('shopold')) + 30 * 24 * H, 'always-open storefront, bought three days ago');
    await shoot(page, `R10-storefront-3-days-${tag}`, { full: false, at: card(page, `Shop Mirror ${n}`) });
    await yes(`Shop Birdcage ${n}`, (await bought('shop29')) + 30 * 24 * H, 'always-open storefront, some hours before the 30 days are over');
    await no(`Shop Lantern ${n}`, day((await bought('shop31')) + 30 * 24 * H), 'always-open storefront, bought 31 days ago');
    await shoot(page, `R10-storefront-31-days-${tag}`, { full: false, at: card(page, `Shop Lantern ${n}`) });
    const paid = async (k) => (await db.digitalReceipt.findUnique({ where: { purchaseId: buyId(k, n) } })).createdAt.getTime();
    await yes(`Won Silver Tray ${n}`, (await paid('win')) + 48 * H, 'auction win of five days ago, paid yesterday');
    await no(`Won Pewter Jug ${n}`, day((await paid('winold')) + 48 * H), 'auction win paid three days ago');
    const stool = flat(await card(page, `Refunded Stool ${n}`).innerText());
    check('R14', `refunded without any request: the receipt says "Refunded", no button, no reason ${tag}`, /\| Refunded \|/.test(stool) && (await ask(page, `Refunded Stool ${n}`).count()) === 0 && !/already been refunded|You can ask|Return requested/.test(stool), stool);
    await L.readable(page, 'R14', `the receipts can be read: refunded, closed, open ${tag}`, 'div.shadow-sm', [/^Refunded$/, /^The return window/, /^You can ask until/]);
    await shoot(page, `R14-refunded-receipt-${tag}`, { full: false, at: card(page, `Refunded Stool ${n}`) });
    await yes(`Auctioned Oil Lamp ${n}`, (await bought('late')) + 48 * H, 'bought after the sale ended');
    await yes(`Hooked Wool Rug ${n}`, (await sale('long')).endDate.getTime() + 72 * H, 'a sale with a window of 72 hours');
    await no(`Attic Trunk ${n}`, 'We cannot reach this seller through FindA.Sale. Email support@finda.sale and we will help you with the return.', 'a seller without an account');
    const api = async (k, body) => { const r = await call(page, 'POST', '/returns/request', { purchaseId: buyId(k, n), reason: 'x', ...body }); return `${r.status} ${r.data?.code || ''} ${r.data?.message || ''}`; };
    const got = [await api('over'), await api('shop31'), await api('gone'), await api('refunded'), await api('foreign'), await api('nothing'), await api('today', { reason: ' ' }), await api('today', { reason: 'y'.repeat(1001) }), await api('today', { purchaseId: { x: 1 } })];
    check('R11', `the server gives the same answers, and nothing is stored ${tag}`, /^400 RETURN_WINDOW_CLOSED/.test(got[0]) && /^400 RETURN_WINDOW_CLOSED/.test(got[1]) && /^400 SELLER_NOT_REACHABLE/.test(got[2]) && /^400 ALREADY_REFUNDED/.test(got[3]) && /^404 PURCHASE_NOT_FOUND/.test(got[4]) && got[4] === got[5] && got.slice(6).every((g) => /^400/.test(g)) && (await db.returnRequest.count({ where: { purchase: { userId: { in: [`qa-buyer${n}`, `qa-other${n}`] } } } })) === 3, got.join(' ; '));
    const wide = await overflow(page); check('R10', `the receipts do not scroll sideways ${tag}`, !wide, wide || '');
    await page.close();
  });
}

/* ---------- strangers ---------- */
async function strangers(view, theme, n, tag, shopper) {
  await step('R12', `others and the shopper cannot answer ${tag}`, async () => {
    const ctx = await context(view, theme, `other${n}`), page = await watched(ctx, '/organizer/orders'), id = (await rows('one', n))[0].id;
    await page.getByRole('heading', { name: /Return requests/i }).waitFor();
    const t = flat(await text(page)), list = await call(page, 'GET', '/returns/organizer'), patch = await call(page, 'PATCH', `/returns/${id}/resolve`, { status: 'APPROVED' });
    check('R12', `another organizer sees none of it and is refused ${tag}`, /No return requests\./.test(t) && !/Oak Rocking Chair/.test(t) && list.status === 200 && list.data.pendingCount === 0 && !list.data.returnRequests.length && patch.status === 404, `list ${JSON.stringify(list.data)} ; answer ${patch.status} ${patch.data?.message}`);
    await shoot(page, `R12-other-organizer-${tag}`, { full: false });
    const d = await open(ctx, '/organizer/dashboard'); check('R12', `no badge and no notice for them ${tag}`, (await badge(d)) === 0 && (await unread(d)) === 0 && !mails(`qa-other${n}@`, /return/i).length); await ctx.close();
    const p2 = await open(shopper, RECEIPTS), own = await call(p2, 'PATCH', `/returns/${id}/resolve`, { status: 'APPROVED' }), peek = await call(p2, 'GET', '/returns/organizer'); await p2.close();
    check('R13', `the shopper cannot answer their own request ${tag}`, own.status === 403 && peek.status === 403, `${own.status} ${own.data?.message} ; list ${peek.status}`);
    const anon = await context(view, theme), p3 = await open(anon, '/faq'), a = await call(p3, 'PATCH', `/returns/${id}/resolve`, { status: 'APPROVED' }); await anon.close();
    const bad = []; for (const [i, s] of [[id, 'PENDING'], [id, undefined]]) { const c = await context(view, theme, `seller${n}`), p = await open(c, '/organizer/orders'), r = await call(p, 'PATCH', `/returns/${i}/resolve`, { status: s }); bad.push(r.status); await c.close(); }
    check('R13', `signed out: refused; made-up answers: refused; the request still waits ${tag}`, a.status === 401 && bad.join() === '400,400' && (await rows('one', n))[0].status === 'PENDING', `${a.status} ; ${bad.join()}`);
  });
}

/* ---------- the seller ---------- */
async function seller(view, theme, n, tag, was) {
  const chair = `Oak Rocking Chair ${n}`, brass = `Brass Candle Holders ${n}`, linen = 'Linen Tablecloth With Twelve';
  const ctx = await context(view, theme, `seller${n}`), row = (page, title) => page.locator('#returns li').filter({ hasText: title });
  await step('S1', `the seller hears of it ${tag}`, async () => {
    const all = mails(`qa-seller${n}@`, /^Return request:/), subjects = all.map((m) => m.subject);
    const notices = await db.notification.findMany({ where: { userId: `qa-seller${n}`, type: 'return_requested' } });
    check('S1', `one mail and one notice for each of the three requests ${tag}`, all.length === 3 && new Set(subjects).size === 3 && notices.length === 3 && mails(`qa-seller${n}@`, /./).length === 3, `mails ${subjects.join(' | ')} ; notices ${notices.length} ; all mails to the seller ${mails(`qa-seller${n}@`, /./).length}`);
    const m = all.find((x) => x.subject.includes('Rocking'))?.html || '';
    check('S1', `the mail names shopper, item, price and reason, leads to the Orders page, HTML in the reason stays text ${tag}`, m.includes(`Bella Buyer ${n} asked to return`) && m.includes('$120.00') && m.includes('No money moves') && m.includes(`${BASE}/organizer/orders#returns`) && m.includes('&lt;b&gt;seat') && !m.includes('<b>seat'), m.slice(0, 700));
    const page = await watched(ctx, '/organizer/dashboard'), b = await badge(page), u = await unread(page);
    check('S2', `the Orders badge counts the requests: one order to hand over and three returns ${tag}`, b === 4 && u === 3, `badge ${b} ; bell ${u}`);
    await shoot(page, `S2-dashboard-badge-${tag}`, { full: false, at: page.getByRole('link', { name: /^Orders/ }).filter({ visible: true }).first() });
    await openBell(page);
    await shoot(page, `S2-bell-${tag}`, { full: false });
    const n1 = page.getByText(`Return request: ${chair}`).filter({ visible: true }).first();
    await n1.click(); await page.waitForURL(/\/organizer\/orders#returns/, { timeout: 20000 }); await row(page, chair).waitFor({ timeout: 20000 }); await settle(page, 900);
    const box = await page.locator('#returns h2').boundingBox();
    check('S3', `the notice opens the return requests on the Orders page ${tag}`, box.y > 40 && box.y < page.viewportSize().height - 100, `heading ${Math.round(box.y)}px from the top ; ${page.url().replace(BASE, '')}`);
    await page.close();
  });
  await step('S4', `Orders page ${tag}`, async () => {
    const page = await watched(ctx, '/organizer/orders'), old = await watched(ctx, '/organizer/orders'); await row(page, chair).waitFor({ timeout: 20000 });
    const t = flat(await page.locator('#returns').innerText()), wide = await overflow(page);
    check('S4', `three waiting, with item, price, shopper, sale and reason ${tag}`, /\(3 waiting\)/i.test(t) && [chair, '$120.00', `Bella Buyer ${n}`, `Lilac Lane Estate Sale ${n}`, 'One leg is loose.', '<b>seat</b>', brass, '$26.50', 'One holder is bent.', linen].every((x) => t.includes(x)) && (t.match(/Waiting for your answer/g) || []).length === 3, t.slice(0, 700));
    check('S4', `no sideways scroll ${tag}`, !wide, wide || '');
    await L.readable(page, 'S4', `the return requests can be read ${tag}`, '#returns', [/^Return requests/i, /^Approve/, /^Decline/, /Waiting for your answer/]);
    await shoot(page, `S4-orders-${tag}`, { full: false, at: '#returns' });
    // Approve, but think twice first.
    await row(page, chair).getByRole('button', { name: 'Approve', exact: true }).click();
    const q = flat(await row(page, chair).innerText());
    check('S5', `Approve asks first and says that it does not refund ${tag}`, /Approve this return\? The shopper is told by email\. This does not refund them: you do that yourself on Payouts\. You can answer only once\./.test(q), q);
    await L.readable(page, 'S5', `the question can be read ${tag}`, '#returns [role="group"]', [/^Approve this return/, /^Yes, approve/, /^Cancel/]);
    await shoot(page, `S5-approve-question-${tag}`, { full: false, at: '#returns [role="group"]' });
    await row(page, chair).getByRole('button', { name: 'Cancel' }).click();
    check('S5', `Cancel changes nothing ${tag}`, !page.sent.length && (await rows('one', n))[0].status === 'PENDING' && (await row(page, chair).getByRole('button', { name: 'Approve', exact: true }).count()) === 1);
    await row(page, chair).getByRole('button', { name: 'Approve', exact: true }).click(); await row(page, chair).getByRole('button', { name: 'Yes, approve' }).click(); await page.waitForTimeout(400);
    const said = await toasts(page); await toastReads(page, /Return approved/, 'success', tag); await settle(page);
    const a = (await rows('one', n))[0], after = flat(await row(page, chair).innerText());
    check('S6', `approved once, the page says so and where the money is sent back ${tag}`, page.sent.join() === 'PATCH 200' && a.status === 'APPROVED' && !!a.resolvedAt && said.join() === 'Return approved. The shopper has been told.' && /Approved \d.*The money has not been sent back by this\. Refund it with the Refund button on Payouts\./.test(after) && /\(2 waiting\)/i.test(await page.locator('#returns h2').innerText()), `${page.sent.join()} ; ${said.join(' / ')} ; ${after}`);
    await shoot(page, `S6-approved-${tag}`, { full: false, at: row(page, chair) });
    // Decline.
    await row(page, brass).getByRole('button', { name: 'Decline', exact: true }).click();
    const dq = flat(await row(page, brass).innerText());
    check('S7', `Decline asks first ${tag}`, /Decline this return\? The shopper is told by email\. You can answer only once\./.test(dq), dq);
    await L.readable(page, 'S7', `the question can be read ${tag}`, '#returns [role="group"]', [/^Yes, decline/]);
    await shoot(page, `S7-decline-question-${tag}`, { full: false, at: '#returns [role="group"]' });
    await row(page, brass).getByRole('button', { name: 'Yes, decline' }).click(); await page.waitForTimeout(400);
    const said2 = await toasts(page); await settle(page);
    check('S7', `declined, stored, said ${tag}`, (await rows('brass', n))[0].status === 'DENIED' && said2.includes('Return declined. The shopper has been told.') && /Declined/.test(await row(page, brass).innerText()), said2.join(' / '));
    await L.readable(page, 'S7', `the answered requests can be read ${tag}`, '#returns', [/^Approved$/, /^Declined$/, /^Payouts/]);
    await shoot(page, `S7-answered-${tag}`, { full: false, at: '#returns' });
    // A tab that still shows the buttons.
    if (await row(old, chair).getByRole('button', { name: 'Decline', exact: true }).count()) {
      await row(old, chair).getByRole('button', { name: 'Decline', exact: true }).click(); await row(old, chair).getByRole('button', { name: 'Yes, decline' }).click(); await old.waitForTimeout(500);
      const no = await toasts(old); await toastReads(old, /already approved/, 'error', tag); await settle(old);
      check('S8', `a second answer from an old tab is refused with the reason, and the tab catches up ${tag}`, no.join() === 'This return request was already approved.' && (await rows('one', n))[0].status === 'APPROVED' && /Approved/.test(await row(old, chair).innerText()), no.join(' / '));
    } else check('S8n', `the old tab had updated itself ${tag}`, null, '');
    await old.close();
    check('S9', `the purchases, their money and the items are exactly as before ${tag}`, (await money(n)) === was, `${JSON.parse(was)[0].length} purchases, ${JSON.parse(was)[1].length} items compared field by field`);
    await row(page, chair).getByRole('link', { name: 'Payouts' }).click(); await page.waitForURL(/\/organizer\/payouts/, { timeout: 20000 }); await page.getByRole('heading', { name: 'Earnings Breakdown' }).waitFor({ timeout: 20000 }); await settle(page);
    const line = page.locator('tr').filter({ hasText: chair }).filter({ visible: true }).first();
    check('S10', `the Payouts link opens the page with a Refund button for this item ${tag}`, (await line.getByRole('button', { name: 'Refund' }).count()) === 1, page.url().replace(BASE, ''));
    await shoot(page, `S10-payouts-${tag}`, { full: false, at: line });
    await netColumn(page, tag);
    const was0 = await db.purchase.findUnique({ where: { id: buyId('grand', n) } });
    for (const price of [4480.5, 1480.5, 480.5, 40]) {
      await db.purchase.update({ where: { id: was0.id }, data: { amount: price, platformFeeAmount: Math.round(price * 8) / 100 } });
      await page.reload(); await line.waitFor({ timeout: 20000 }); await settle(page); await netColumn(page, tag, price.toFixed(2));
    }
    await db.purchase.update({ where: { id: was0.id }, data: { amount: was0.amount, platformFeeAmount: was0.platformFeeAmount } });
    const d = await open(ctx, '/organizer/dashboard'); const b = await badge(d);
    check('S11', `the badge went down to the one order and the one request left ${tag}`, b === 2, `badge ${b}`);
    await page.close();
  });
  return { ctx, row };
}

/* ---------- the shopper hears back, and asks again ---------- */
async function shopperHears(ctx, sctx, n, tag, i) {
  const chair = `Oak Rocking Chair ${n}`, brass = `Brass Candle Holders ${n}`, vase = `Blue Glass Vase ${n}`;
  await step('H1', `the shopper sees the answer ${tag}`, async () => {
    const mine = mails(`qa-buyer${n}@`, /./), up = mine.find((m) => m.subject === `Return approved: ${chair}`), down = mine.find((m) => m.subject === `Return declined: ${brass}`);
    check('H1', `exactly one mail for each answer ${tag}`, mine.length === 2 && up && down && up.html.includes(`Selma Seller ${n} Sales approved your request`) && up.html.includes('/shopper/history?view=receipts&amp;tab=returns') && down.html.includes('declined your request'), `${mine.map((m) => m.subject).join(' | ')} ; ${up?.html?.slice(0, 420)}`);
    const page = await watched(ctx, '/'), u = await unread(page); await openBell(page);
    await shoot(page, `H2-bell-${tag}`, { full: false });
    await page.getByText(`Return approved: ${chair}`).filter({ visible: true }).first().click(); await page.waitForURL(/tab=returns/, { timeout: 20000 }); await page.getByText('Return requested').first().waitFor({ timeout: 20000 }); await settle(page);
    const t = flat(await text(page));
    check('H2', `the bell has both answers and opens the Returns tab with them ${tag}`, u === 2 && /Returns \(3\)/.test(t) && /\| Return approved \|/.test(t) && /\| Return declined \|/.test(t) && /The seller makes the refund\. Message them to agree how you hand the item back\./.test(t) && (t.match(/Answered \d/g) || []).length === 2, `bell ${u} ; ${t.slice(t.indexOf('Returns ('), t.indexOf('Returns (') + 600)}`);
    await L.readable(page, 'H2n', `the Returns tab ${tag}`, 'div.shadow-sm', [/^Return approved$/, /^Return declined$/, /^Return requested$/]);
    await shoot(page, `H2-returns-answered-${tag}`, { full: false, at: page.getByText('Return approved', { exact: true }).filter({ visible: true }).first() });
    await page.getByRole('button', { name: /^Receipts \(/ }).click(); await card(page, chair).waitFor(); await settle(page);
    const c1 = flat(await card(page, chair).innerText()), c2 = flat(await card(page, vase).innerText());
    check('H3', `the receipts say approved and declined; approved cannot be asked again ${tag}`, /Return approved \(/.test(c1) && (await ask(page, chair).count()) === 0 && c2.includes(`Return declined: ${brass}`), `${c1} || ${c2}`);
    await shoot(page, `H3-receipt-declined-${tag}`, { full: false, at: page.getByText(`Return declined: ${brass}`) });
    const no = await call(page, 'POST', '/returns/request', { purchaseId: buyId('one', n), reason: 'again' });
    check('H3', `asking again after an approval: refused ${tag}`, no.status === 409 && no.data.code === 'RETURN_ALREADY_APPROVED', `${no.status} ${no.data?.message}`);
    await ask(page, vase).click(); await page.locator('#return-item').selectOption({ label: brass });
    const told = await send(page, 'Please look at the photo again, it is bent.'); await page.getByRole('button', { name: 'Done' }).click(); await page.goto(BASE + RECEIPTS); await card(page, vase).waitFor(); await settle(page);
    const list = await rows('brass', n), c3 = flat(await card(page, vase).innerText());
    check('H4', `after a decline the shopper can ask again: a second request, one more mail to the seller ${tag}`, /Return request sent/.test(told) && list.map((r) => r.status).join() === 'DENIED,PENDING' && c3.includes(`Return requested: ${brass}`) && !c3.includes(`Return declined: ${brass}`) && mails(`qa-seller${n}@`, /^Return request: Brass/).length === 2, `${list.map((r) => r.status).join()} ; ${c3}`);
    const d = await open(sctx, '/organizer/dashboard'); check('H4', `the seller's badge goes up again ${tag}`, (await badge(d)) === 3); await d.close();
    if (i === 0) {
      await db.purchase.update({ where: { id: buyId('one', n) }, data: { status: 'REFUNDED', refundedAmount: 120, refundedAt: new Date() } });
      const s = await open(sctx, '/organizer/orders'); await s.locator('#returns li').first().waitFor(); const li = flat(await s.locator('#returns li').filter({ hasText: chair }).innerText());
      await page.goto(`${BASE}/shopper/history?view=receipts&tab=returns`); await page.getByText('Refunded', { exact: true }).first().waitFor({ timeout: 15000 }).catch(() => {}); const t2 = flat(await text(page));
      check('H5', 'once refunded, both sides say so', /\| Refunded \|/.test(li) && /This purchase has already been refunded\./.test(li) && !/Refund it with|has not been sent back/.test(li) && new RegExp(`${chair}[^|]*\\|[^|]*\\| Refunded \\|`).test(t2) && !/The seller makes the refund\. Message them/.test(t2), `${li} || ${t2.slice(t2.indexOf('Returns ('), t2.indexOf('Returns (') + 500)}`);
    }
    await page.close();
  });
}

/* ---------- refunded without an answer ---------- */
async function refundedUnanswered(ctx, sctx, n, tag) {
  const piano = 'Grand Piano With Its Bench';
  await step('K1', `refund of a purchase whose return request nobody answered ${tag}`, async () => {
    const page = await receipts(ctx, n), rowOf = (p) => p.locator('#returns li').filter({ hasText: piano });
    await ask(page, piano).click(); await page.locator(MODAL).waitFor(); await send(page, 'It does not fit through the door.'); await page.getByRole('button', { name: 'Done' }).click();
    const seller = await watched(sctx, '/organizer/orders'), old = await watched(sctx, '/organizer/orders'); await rowOf(seller).waitFor({ timeout: 20000 }); await rowOf(old).waitFor({ timeout: 20000 });
    const waiting = async (p) => Number((await p.locator('#returns h2').innerText()).match(/\((\d+) waiting\)/i)?.[1] || 0), w0 = await waiting(seller), b0 = await (async () => { const d = await open(sctx, '/organizer/dashboard'), b = await badge(d); await d.close(); return b; })();
    await shoot(seller, `K1-before-refund-${tag}`, { full: false, at: rowOf(seller) });
    // The real way: the Payouts link in the heading, Refund, and back. Nothing is reloaded, so the page has to catch up by itself.
    await seller.locator('#returns').getByRole('link', { name: 'Payouts' }).first().click(); await seller.waitForURL(/\/organizer\/payouts/, { timeout: 20000 });
    const line = seller.locator('tr').filter({ hasText: piano }).filter({ visible: true }).first(); await line.waitFor({ timeout: 20000 }); await settle(seller);
    await line.getByRole('button', { name: 'Refund' }).click(); await seller.getByRole('heading', { name: 'Confirm Refund' }).waitFor();
    await shoot(seller, `K1-confirm-refund-${tag}`, { full: false });
    await seller.locator('div.fixed.inset-0').getByRole('button', { name: 'Refund', exact: true }).last().click(); await seller.waitForTimeout(700);
    const said = await toasts(seller), p = await db.purchase.findUnique({ where: { id: buyId('grand', n) } });
    check('K1', `the seller refunds on Payouts instead of answering ${tag}`, p.status === 'REFUNDED' && p.refundedAmount === 12480.5 && said.includes('Refund issued'), `${p.status} ${p.refundedAmount} ; ${said.join(' / ')}`);
    await seller.goBack(); await rowOf(seller).waitFor({ timeout: 20000 }); await settle(seller, 1200);
    const li = flat(await rowOf(seller).innerText()), w1 = await waiting(seller);
    check('K2', `back on Orders without a reload: "Refunded", no buttons, one less waiting ${tag}`, /\| Refunded \|/.test(li) && /This purchase has already been refunded\./.test(li) && (await rowOf(seller).getByRole('button').count()) === 0 && !/Waiting for your answer/.test(li) && w1 === w0 - 1, `${w0} -> ${w1} waiting ; ${li}`);
    await L.readable(seller, 'K2', `the return requests can be read ${tag}`, '#returns', [/^Refunded$/, /already been refunded/]);
    await shoot(seller, `K2-orders-refunded-${tag}`, { full: false, at: rowOf(seller) });
    const d = await open(sctx, '/organizer/dashboard'), b1 = await badge(d); await d.close();
    check('K2', `the Orders badge no longer counts it ${tag}`, b1 === b0 - 1, `${b0} -> ${b1}`);
    // The tab from before still has Approve.
    if (await rowOf(old).getByRole('button', { name: 'Approve', exact: true }).count()) {
      await rowOf(old).getByRole('button', { name: 'Approve', exact: true }).click(); await rowOf(old).getByRole('button', { name: 'Yes, approve' }).click(); await old.waitForTimeout(600);
      const no = await toasts(old); await L.pix(old, `K3-old-tab-${tag}`); await settle(old);
      check('K3', `Approve in a tab from before: refused, the shopper gets no answer, the tab catches up ${tag}`, no.join() === 'This purchase has already been refunded. The shopper was not sent an answer.' && old.sent.join() === 'PATCH 409' && (await rows('grand', n))[0].status === 'PENDING' && !mails(`qa-buyer${n}@`, /^Return approved: Grand/).length && (await rowOf(old).getByRole('button').count()) === 0, `${no.join(' / ')} ; ${old.sent.join()}`);
    } else check('K3n', `the old tab had updated itself ${tag}`, null, '');
    await page.reload(); await card(page, piano).waitFor(); await settle(page);
    const c = flat(await card(page, piano).innerText());
    check('K4', `the shopper's receipt says "Refunded" and nothing about a return ${tag}`, /\| Refunded \|/.test(c) && (await ask(page, piano).count()) === 0 && !/Return requested|You can ask|already been refunded/.test(c), c);
    await shoot(page, `K4-receipt-refunded-${tag}`, { full: false, at: card(page, piano) });
    await page.getByRole('button', { name: /^Returns \(/ }).click(); await page.waitForTimeout(500);
    const box = page.locator('div.shadow-sm').filter({ hasText: piano }).last(), r = flat(await box.innerText());
    check('K4', `so does the Returns tab ${tag}`, /\| Refunded \|/.test(r) && !/Return requested|Waiting|Answered/.test(r), r);
    await L.readable(page, 'K4', `the Returns tab can be read ${tag}`, 'div.shadow-sm', [/^Refunded$/]);
    await shoot(page, `K4-returns-tab-refunded-${tag}`, { full: false, at: box });
    const wide = await overflow(page); check('K4', `no sideways scroll ${tag}`, !wide, wide || '');
    for (const p2 of [page, seller, old]) await p2.close();
  });
}

/* ---------- three times no ---------- */
async function threeTimesNo(ctx, sctx, n, tag, i) {
  const rug = `Hooked Wool Rug ${n}`;
  await step('Q1', `the same item asked back four times ${tag}`, async () => {
    const seller = await watched(sctx, '/organizer/orders'); let stale;
    const text4 = 'The seller has declined the return of this purchase 3 times, so you cannot ask again. If something is wrong with the item, use Report Issue on your receipt.';
    for (let k = 1; k <= 3; k++) {
      const page = await receipts(ctx, n); if (k === 3) stale = await receipts(ctx, n);
      await ask(page, rug).click(); const told = await send(page, `Try ${k}: the colour is wrong.`);
      if (!/Return request sent/.test(told)) check('Q1', `request ${k} is taken ${tag}`, false, told);
      await page.close(); await seller.reload(); const li = seller.locator('#returns li').filter({ hasText: `Try ${k}:` }); await li.waitFor({ timeout: 20000 });
      await li.getByRole('button', { name: 'Decline', exact: true }).click(); await li.getByRole('button', { name: 'Yes, decline' }).click(); await li.getByText('Declined', { exact: true }).waitFor({ timeout: 15000 });
    }
    check('Q1', `three requests, three times declined ${tag}`, (await rows('long', n)).map((r) => r.status).join() === 'DENIED,DENIED,DENIED');
    const page = await receipts(ctx, n), c = flat(await card(page, rug).innerText()), api = await call(page, 'POST', '/returns/request', { purchaseId: buyId('long', n), reason: 'Try 4' });
    check('Q2', `no fourth: no button, the receipt says why ${tag}`, (await ask(page, rug).count()) === 0 && c.includes('Return declined') && c.includes(text4) && !/You can ask until/.test(c), c);
    check('Q2', `the server refuses the fourth with the same words, nothing stored ${tag}`, api.status >= 400 && api.status < 500 && api.data.code === 'RETURN_LIMIT_REACHED' && api.data.message === text4 && (await rows('long', n)).length === 3, `${api.status} ${api.data?.code} ${api.data?.message}`);
    await L.readable(page, 'Q2', `the text can be read ${tag}`, 'div.shadow-sm', [/declined the return of this purchase 3 times/]);
    await shoot(page, `Q2-no-fourth-${tag}`, { full: false, at: card(page, rug).getByText(/3 times/) });
    if (await ask(stale, rug).count()) {
      await ask(stale, rug).click(); const no = await send(stale, 'Try 4 from a tab left open.');
      check('Q3', `a tab left open: the window refuses with the words, and the button goes ${tag}`, no.includes(text4) && (await rows('long', n)).length === 3, no);
      await shoot(stale, `Q3-fourth-refused-${tag}`, { full: false });
      await stale.getByRole('button', { name: 'Cancel' }).click(); await settle(stale); check('Q3', `button gone afterwards ${tag}`, (await ask(stale, rug).count()) === 0);
    } else check('Q3n', `the open tab had updated itself ${tag}`, null, '');
    for (const p of [page, stale, seller]) await p.close();
  });
  if (i === 0) await step('N1', 'asked on day 30, refunded a day later', async () => {
    const page = await receipts(ctx, n), cage = `Shop Birdcage ${n}`; await ask(page, cage).click(); await page.locator(MODAL).waitFor(); await send(page, 'It is rusty.'); await page.close();
    await db.purchase.update({ where: { id: buyId('shop29', n) }, data: { createdAt: new Date(Date.now() - 30.3 * 24 * H) } });
    const s = await watched(sctx, '/organizer/orders'), li = s.locator('#returns li').filter({ hasText: cage }); await li.waitFor({ timeout: 20000 });
    await li.getByRole('button', { name: 'Approve', exact: true }).click(); await li.getByRole('button', { name: 'Yes, approve' }).click(); await s.waitForTimeout(700); await settle(s);
    await li.getByRole('link', { name: 'Payouts' }).click(); await s.waitForURL(/payouts/); const line = s.locator('tr').filter({ hasText: cage }).filter({ visible: true }).first(); await line.waitFor({ timeout: 20000 }); await settle(s);
    await line.getByRole('button', { name: 'Refund' }).click(); await s.locator('div.fixed.inset-0').getByRole('button', { name: 'Refund', exact: true }).last().click(); await s.waitForTimeout(900);
    const p = await db.purchase.findUnique({ where: { id: buyId('shop29', n) } }), said = await toasts(s);
    check('N1', 'a return asked for within the 30 days and approved can still be refunded', p.status === 'REFUNDED', `${p.status} ; ${said.join(' / ')}`);
    await L.pix(s, 'N1-late-refund-desk-light'); await s.close();
  });
  if (i === 0) await step('N2', 'a disputed purchase', async () => {
    await db.returnRequest.create({ data: { purchaseId: buyId('vase', n), reason: 'Asked, then went to the bank.' } }); await db.purchase.update({ where: { id: buyId('vase', n) }, data: { status: 'DISPUTED' } });
    const s = await open(sctx, '/organizer/orders'), li = s.locator('#returns li').filter({ hasText: `Blue Glass Vase ${n}` }); await li.waitFor(); const a = flat(await li.innerText());
    const page = await open(ctx, '/shopper/history?view=receipts&tab=returns'); await page.getByText('Disputed with your bank').waitFor({ timeout: 10000 }).catch(() => {}); const b = flat(await text(page));
    check('N2', 'a request on a purchase disputed at the bank waits for nobody', /No answer needed/.test(a) && /settled there/.test(a) && (await li.getByRole('button').count()) === 0 && /Disputed with your bank/.test(b), a);
    await page.close(); await s.close();
  });
}

main(async () => {
  for (const [i, [view, theme]] of CONFIGS.entries()) {
    const n = i + 1, tag = `${view}-${theme}`;
    await step('R0', `sign in ${tag}`, async () => { for (const r of [`buyer${n}`, `seller${n}`, `other${n}`]) await (await signIn(r, view, theme)).ctx.close(); });
    const shopper = await context(view, theme, `buyer${n}`);
    await shopperAsks(shopper, n, tag);
    const was = await money(n);
    await strangers(view, theme, n, tag, shopper);
    const { ctx } = await seller(view, theme, n, tag, was);
    await shopperHears(shopper, ctx, n, tag, i);
    await refundedUnanswered(shopper, ctx, n, tag);
    await threeTimesNo(shopper, ctx, n, tag, i);
    await ctx.close(); await shopper.close();
  }
});
