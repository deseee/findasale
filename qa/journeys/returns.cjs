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
    check('R9', `the Returns tab has all three, waiting for the seller ${tag}`, /Returns \(3\)/.test(t) && (t.match(/Waiting for the seller/g) || []).length === 3 && t.includes('The <b>seat</b> is cracked too.') && t.includes('Two napkins are missing.'), t.match(/Returns \(\d+\)/)?.[0]);
    await shoot(page, `R9-returns-tab-${tag}`, { full: false, at: page.getByText('Waiting for the seller').first() });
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
    await yes(`Shop Teapot ${n}`, (await bought('today')) + 48 * H, 'always-open storefront, bought today');
    await shoot(page, `R10-storefront-today-${tag}`, { full: false, at: card(page, `Shop Teapot ${n}`) });
    await no(`Shop Mirror ${n}`, day((await bought('shopold')) + 48 * H), 'always-open storefront, bought three days ago');
    await yes(`Auctioned Oil Lamp ${n}`, (await bought('late')) + 48 * H, 'bought after the sale ended');
    await yes(`Hooked Wool Rug ${n}`, (await sale('long')).endDate.getTime() + 72 * H, 'a sale with a window of 72 hours');
    await no(`Attic Trunk ${n}`, 'We cannot reach this seller through FindA.Sale. Email support@finda.sale and we will help you with the return.', 'a seller without an account');
    const api = async (k, body) => { const r = await call(page, 'POST', '/returns/request', { purchaseId: buyId(k, n), reason: 'x', ...body }); return `${r.status} ${r.data?.code || ''} ${r.data?.message || ''}`; };
    const got = [await api('over'), await api('shopold'), await api('gone'), await api('refunded'), await api('foreign'), await api('nothing'), await api('today', { reason: ' ' }), await api('today', { reason: 'y'.repeat(1001) }), await api('today', { purchaseId: { x: 1 } })];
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
    const said = await toasts(page); await settle(page);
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
      const no = await toasts(old); await settle(old);
      check('S8', `a second answer from an old tab is refused with the reason, and the tab catches up ${tag}`, no.join() === 'This return request was already approved.' && (await rows('one', n))[0].status === 'APPROVED' && /Approved/.test(await row(old, chair).innerText()), no.join(' / '));
    } else check('S8n', `the old tab had updated itself ${tag}`, null, '');
    await old.close();
    check('S9', `the purchases, their money and the items are exactly as before ${tag}`, (await money(n)) === was, `${JSON.parse(was)[0].length} purchases, ${JSON.parse(was)[1].length} items compared field by field`);
    await row(page, chair).getByRole('link', { name: 'Payouts' }).click(); await page.waitForURL(/\/organizer\/payouts/, { timeout: 20000 }); await page.getByRole('heading', { name: 'Earnings Breakdown' }).waitFor({ timeout: 20000 }); await settle(page);
    const line = page.locator('tr').filter({ hasText: chair }).filter({ visible: true }).first();
    check('S10', `the Payouts link opens the page with a Refund button for this item ${tag}`, (await line.getByRole('button', { name: 'Refund' }).count()) === 1, page.url().replace(BASE, ''));
    await shoot(page, `S10-payouts-${tag}`, { full: false, at: line });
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
    await page.getByText(`Return approved: ${chair}`).filter({ visible: true }).first().click(); await page.waitForURL(/tab=returns/, { timeout: 20000 }); await page.getByText('Waiting for the seller').first().waitFor({ timeout: 20000 }); await settle(page);
    const t = flat(await text(page));
    check('H2', `the bell has both answers and opens the Returns tab with them ${tag}`, u === 2 && /Returns \(3\)/.test(t) && /\| Approved \|/.test(t) && /\| Declined \|/.test(t) && /The seller makes the refund\. Message them to agree how you hand the item back\./.test(t) && (t.match(/Answered \d/g) || []).length === 2, `bell ${u} ; ${t.slice(t.indexOf('Returns ('), t.indexOf('Returns (') + 600)}`);
    await L.readable(page, 'H2n', `the Returns tab ${tag}`, 'div.shadow-sm', [/^Approved$/, /^Declined$/]);
    await shoot(page, `H2-returns-answered-${tag}`, { full: false, at: page.getByText('Approved', { exact: true }).filter({ visible: true }).first() });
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
      await page.goto(`${BASE}/shopper/history?view=receipts&tab=returns`); await page.getByText('Refunded.').first().waitFor({ timeout: 15000 }).catch(() => {}); const t2 = flat(await text(page));
      check('H5', 'once refunded, both sides say so', /This purchase has been refunded\./.test(li) && /Refunded\./.test(t2) && !/The seller makes the refund\. Message them/.test(t2), `${li} || ${t2.match(/[^|]*Refunded\.[^|]*/)?.[0]}`);
    }
    await page.close();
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
    await ctx.close(); await shopper.close();
  }
});
