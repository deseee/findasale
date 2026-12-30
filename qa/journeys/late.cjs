// PR 135: a return asked for on day 29 and approved on day 31 is refunded on Payouts, once, by card and in cash. Without an
// approved request day 31 is too late, and the page says what to do. Days pass by moving the rows back, not by moving the clock.
const crypto = require('crypto');
const L = require('../lib.cjs');
const { jsonl, mails, flat, MODAL, RECEIPTS, card, ask, toasts, watched, dialogReads } = require('../people.cjs');
const { db, H, CONFIGS, context, open, settle, text, shoot, check, step, main, signIn, call, expected, overflow } = L;
L.VIEWS.desk.width = 1440;
expected.push(/^500 GET \/api\/geocode\?/);
const D = 24 * H, day = (ms) => new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/Detroit' });
/** As the app stores a Square token (utils/tokenCrypto.ts), with the made-up key of qa/env.sh. */
const locked = (word) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', Buffer.from(process.env.SOCIAL_TOKEN_ENC_KEY, 'hex'), iv), t = Buffer.concat([c.update(word, 'utf8'), c.final()]); return `enc:v1:${iv.toString('hex')}:${c.getAuthTag().toString('hex')}:${t.toString('hex')}`; };
const get = (id) => db.purchase.findUnique({ where: { id } });
const square = (id) => jsonl('square.jsonl').filter((r) => r.payment === `${id}-pay`);
const EARN = 'table[aria-label="Earnings by item"]';
const DASH = 'Refunds can only be issued here within 30 days of purchase, or within 30 days after the seller approves a return that was asked for in time.';
const INSTEAD = { SQUARE: 'Refund it in your Square Dashboard instead.', CASH: 'Give the buyer the money back directly instead.' };

async function sold(n, key, title, processor, days, request) {
  const id = `qa-late-${key}${n}`, saleId = `cqartshop${n}`.padEnd(25, '0');
  await db.item.create({ data: { id: `${id}-item`, title, description: title, saleId, organizerId: `qa-org-seller${n}`, price: 40, category: 'Furniture', condition: 'GOOD', photoUrls: [], status: 'SOLD', stockTotal: 1, stockSold: 1, draftStatus: 'PUBLISHED', embedding: [] } });
  await db.purchase.create({ data: { id, amount: 40, platformFeeAmount: 3, status: 'PAID', userId: `qa-buyer${n}`, itemId: `${id}-item`, saleId, createdAt: new Date(Date.now() - days * D), processor, ...(processor === 'SQUARE' ? { squarePaymentId: `${id}-pay` } : { stripePaymentIntentId: `cash_${id}` }) } });
  if (request) await db.returnRequest.create({ data: { purchaseId: id, reason: 'It wobbles.', status: request.status || 'APPROVED', requestedAt: new Date(Date.now() - request.asked * D), resolvedAt: request.answered === undefined ? null : new Date(Date.now() - request.answered * D) } });
  return id;
}
async function pass(id, days) {
  const p = await get(id); await db.purchase.update({ where: { id }, data: { createdAt: new Date(p.createdAt.getTime() - days * D) } });
  for (const r of await db.returnRequest.findMany({ where: { purchaseId: id } })) await db.returnRequest.update({ where: { id: r.id }, data: { requestedAt: new Date(r.requestedAt.getTime() - days * D) } });
}
const line = (page, title) => page.locator(`${EARN} tbody tr`).filter({ hasText: title });
const tiles = async (page) => { const t = flat(await text(page)); return ['Gross Revenue', 'Platform Fees', 'Est. Net Payout'].map((l) => Number(t.match(new RegExp(`(-?)\\$([\\d.]+) \\| ${l}`)).slice(1, 3).join(''))); };
const payouts = async (ctx) => { const p = await watched(ctx, '/organizer/payouts'); await p.locator(EARN).waitFor({ timeout: 25000 }); await settle(p); return p; };
const dialog = (page) => page.locator('div.fixed.inset-0').filter({ has: page.getByRole('heading', { name: 'Confirm Refund' }) }).last();
async function press(page, title, { twice } = {}) {
  await line(page, title).getByRole('button', { name: `Refund ${title}` }).click(); const box = dialog(page); await box.waitFor({ timeout: 6000 });
  const go = box.getByRole('button', { name: 'Refund', exact: true }); if (twice) await go.dblclick(); else await go.click();
  await page.waitForTimeout(300); await page.waitForFunction(() => !/Refunding…/.test(document.body.innerText), null, { timeout: 20000 }); await page.waitForTimeout(400);
  return (await box.count()) ? flat(await box.innerText()) : '';
}
/** Refund on Payouts is refused with these words, and nothing has moved. */
async function refused(page, id, title, processor, name, tag, shot) {
  const before = page.sent.length, said = await press(page, title), p = await get(id), pop = await toasts(page), want = `${DASH} ${INSTEAD[processor]}`;
  check('E1', `day 31, ${name}: refused, the dialog says what to do instead, nothing moved ${tag}`, said.includes(want) && page.sent.slice(before).join() === 'POST 400' && p.status === 'PAID' && !p.refundedAmount && !square(id).length, `${page.sent.slice(before).join()} ; ${said} ; ${p.status}`);
  if (shot) { await dialogReads(page, 'E1', `the refusal can be read ${tag}`, [/^Refunds can only be issued here/]); const b = await dialog(page).locator('> div').boundingBox(), v = page.viewportSize(); check('E1', `the dialog with the refusal fits the screen ${tag}`, b.x >= 0 && b.y >= 0 && b.x + b.width <= v.width && b.y + b.height <= v.height, JSON.stringify(b)); await shoot(page, `E1-${shot}-${tag}`, { full: false }); }
  await dialog(page).getByRole('button', { name: 'Cancel' }).click(); await page.waitForTimeout(200);
  return pop;
}

async function lateRefund(shopper, seller, n, tag, processor) {
  const title = processor === 'SQUARE' ? `Birdcage Paid By Card ${n}` : `Candlestick Paid In Cash ${n}`, key = processor.toLowerCase();
  await step('D1', `asked on day 29, approved and refunded on day 31, ${key} ${tag}`, async () => {
    const id = await sold(n, key, title, processor, 29), org = () => db.organizer.findUnique({ where: { id: `qa-org-seller${n}` } });
    const page = await watched(shopper, RECEIPTS); await card(page, title).waitFor({ timeout: 25000 }); await settle(page);
    await ask(page, title).click(); await page.locator(MODAL).waitFor(); await page.locator('#reason').fill('It is rusty.'); await page.getByRole('button', { name: 'Submit Return' }).click(); await page.getByText('Return request sent').waitFor({ timeout: 15000 });
    check('D1', `day 29: the shopper can ask to return it, ${key} ${tag}`, (await db.returnRequest.findMany({ where: { purchaseId: id } })).map((r) => r.status).join() === 'PENDING');
    await pass(id, 2); // two days go by
    const old = await payouts(seller); await refused(old, id, title, processor, `asked in time but not answered yet, ${key}`, tag, processor === 'SQUARE' ? 'not-approved' : '');
    // Approve on Orders.
    const s = await watched(seller, '/organizer/orders'), li = s.locator('#returns li').filter({ hasText: title }); await li.waitFor({ timeout: 25000 });
    await li.getByRole('button', { name: 'Approve', exact: true }).click(); const q = flat(await li.innerText()); await li.getByRole('button', { name: 'Yes, approve' }).click(); await li.getByText('Approved', { exact: true }).waitFor({ timeout: 15000 }); await settle(s);
    const r = await db.returnRequest.findFirst({ where: { purchaseId: id } }), told = flat(await li.innerText()), until = day(r.resolvedAt.getTime() + 30 * D);
    check('D2', `day 31: approved, and Orders says until when it can be refunded, ${key} ${tag}`, r.status === 'APPROVED' && /yourself on Payouts, within 30 days\./.test(q) && told.includes(`Refund it with the Refund button on Payouts until ${until}.`), told);
    await shoot(s, `D2-approved-${key}-${tag}`, { full: false, at: li });
    // Refund on Payouts, pressing twice.
    const fee0 = (await org()).cashFeeBalance; await li.getByRole('link', { name: 'Payouts' }).click(); await s.waitForURL(/payouts/); await line(s, title).waitFor({ timeout: 25000 }); await settle(s);
    const t0 = await tiles(s), cells = await line(s, title).locator('td').allInnerTexts(), from = s.sent.length;
    check('D3', `Payouts shows price 40, fee 3, net 37, ${key} ${tag}`, cells[3].trim() === '$40.00' && cells[4].trim() === '−$3.00' && cells[5].trim() === '$37.00', cells.join(' | '));
    const left = await press(s, title, { twice: true }), said = await toasts(s), p = await get(id), sq = square(id);
    check('D3', `refunded once, though pressed twice, ${key} ${tag}`, !left && said.includes('Refund issued') && s.sent.slice(from).filter((x) => x === 'POST 200').length === 1 && p.status === 'REFUNDED' && p.refundedAmount === 40 && p.refundInitiatedBy === 'organizer' && Date.now() - p.refundedAt < 60000, `${s.sent.slice(from).join()} ; ${said.join(' / ')} ; ${p.status} ${p.refundedAmount} by ${p.refundInitiatedBy} ; ${left}`);
    check('D3', processor === 'SQUARE' ? `Square is asked once for the whole 40.00 dollars, with the seller's token ${tag}` : `Square is not asked for a cash sale ${tag}`, processor === 'SQUARE' ? sq.length === 1 && Number(sq[0].amount.amount) === 4000 && sq[0].amount.currency === 'USD' && sq[0].token === `Bearer qa-square-${n}` : !sq.length, JSON.stringify(sq));
    await shoot(s, `D3-refunded-${key}-${tag}`, { full: false, at: 'h2:has-text("Refund History")' });
    await settle(s, 900); const t1 = await tiles(s), hist = flat(await s.locator('table').last().locator('tr').filter({ hasText: title }).innerText()), diff = t0.map((x, k) => Math.round((t1[k] - x) * 100) / 100);
    check('D4', `the totals go down by 40, the fees by 3, the net by 37, and it is in Refund History, ${key} ${tag}`, diff.join() === '-40,3,-37' && !(await line(s, title).count()) && (hist.match(/\$40\.00/g) || []).length === 2 && (s.viewportSize().width < 700 || hist.includes(day(Date.now()))), `${t0} -> ${t1} ; ${hist}`);
    const fee1 = (await org()).cashFeeBalance, item = await db.item.findUnique({ where: { id: `${id}-item` } });
    check('D4', `${processor === 'CASH' ? 'the 3 dollars commission of the cash sale are owed no longer' : 'the balance of cash commissions is not touched'}, the item is for sale again, one in stock, ${key} ${tag}`, Math.abs(fee0 - fee1 - (processor === 'CASH' ? 3 : 0)) < 0.001 && item.status === 'AVAILABLE' && item.stockSold === 0, `${fee0} -> ${fee1} ; ${item.status}, sold ${item.stockSold}`);
    // Again, from the page left open and from the server.
    const again = (await line(old, title).count()) ? await press(old, title) : 'already refunded: the page left open had caught up', api = await call(old, 'POST', `/stripe/refund/${id}`), after = await get(id);
    check('D5', `a second refund from a page left open is refused, nothing goes out twice, ${key} ${tag}`, /refunded/i.test(again) && api.status === 400 && after.refundedAmount === 40 && square(id).length === sq.length && Math.abs((await org()).cashFeeBalance - fee1) < 0.001, `${again} ; ${api.status} ${api.data?.message}`);
    await L.pix(old, `D5-second-refused-${key}-${tag}`); await old.close();
    // The shopper.
    await page.goto(L.BASE + RECEIPTS); await card(page, title).waitFor({ timeout: 25000 }); await settle(page); const c = flat(await card(page, title).innerText());
    check('D6', `the shopper's receipt says "Refunded", no return button, ${key} ${tag}`, /\| Refunded \|/.test(c) && !(await ask(page, title).count()) && !/Return requested|Return approved|You can ask/.test(c), c);
    await shoot(page, `D6-receipt-${key}-${tag}`, { full: false, at: card(page, title) });
    await page.getByRole('button', { name: /^Returns \(/ }).click(); await page.waitForTimeout(500); const b = flat(await page.locator('div.shadow-sm').filter({ hasText: title }).last().innerText());
    const mail = mails(`qa-buyer${n}@`, /^Refund processed/).filter((m) => m.html.includes(title)), bell = await db.notification.findMany({ where: { userId: `qa-buyer${n}`, type: 'refund_issued', body: { contains: title } } });
    check('D6', `so does the Returns tab; one mail and one notice, both with $40.00, ${key} ${tag}`, /\| Refunded \|/.test(b) && mail.length === 1 && mail[0].html.includes('$40.00') && bell.length === 1 && bell[0].body.includes('$40.00'), `${b} ; mails ${mail.length} ; ${bell.map((x) => x.body).join(' / ')}`);
    const o = await open(seller, '/organizer/orders'), gone = o.locator('#returns li').filter({ hasText: title }); await gone.waitFor({ timeout: 20000 }); const g = flat(await gone.innerText());
    check('D7', `Orders says refunded, no more "until", ${key} ${tag}`, /\| Refunded \|/.test(g) && !/ until |Refund it with/.test(g), g); await o.close(); await page.close(); await s.close();
  });
}

main(async () => {
  for (const [i, [view, theme]] of CONFIGS.entries()) {
    const n = i + 1, tag = `${view}-${theme}`;
    await step('R0', `sign in ${tag}`, async () => { for (const r of [`buyer${n}`, `seller${n}`]) await (await signIn(r, view, theme)).ctx.close(); });
    await db.organizer.update({ where: { id: `qa-org-seller${n}` }, data: { cashFeeBalance: 10, squareOnboarded: true, squareMerchantId: `QASELLER${n}`, squareAccessTokenEncrypted: locked(`qa-square-${n}`), squareTokenExpiresAt: new Date(Date.now() + 90 * D) } });
    const shopper = await context(view, theme, `buyer${n}`), seller = await context(view, theme, `seller${n}`);
    await lateRefund(shopper, seller, n, tag, 'SQUARE');
    await lateRefund(shopper, seller, n, tag, 'CASH');
    await step('E1', `day 31 without an approved request ${tag}`, async () => {
      const a = await sold(n, 'none', `Lantern Never Asked About ${n}`, 'SQUARE', 31), c = await sold(n, 'nocash', `Cash Bell Never Asked About ${n}`, 'CASH', 31), d = await sold(n, 'denied', `Declined Doorstop ${n}`, 'SQUARE', 31, { asked: 2, answered: 0.1, status: 'DENIED' });
      const p = await payouts(seller);
      await refused(p, a, `Lantern Never Asked About ${n}`, 'SQUARE', 'no request, card', tag, 'no-request-card');
      await refused(p, c, `Cash Bell Never Asked About ${n}`, 'CASH', 'no request, cash', tag, 'no-request-cash');
      await refused(p, d, `Declined Doorstop ${n}`, 'SQUARE', 'a declined request', tag, '');
      const wide = await overflow(p); check('E1', `Payouts does not scroll sideways ${tag}`, !wide, wide || ''); await p.close();
    });
    if (i === 0) await step('F1', 'the edges of the 30 days', async () => {
      const young = await sold(n, 'day29', 'Ordinary Refund On Day 29', 'CASH', 29.5), ended = await sold(n, 'ended', 'Approved Over A Month Ago', 'SQUARE', 65, { asked: 36, answered: 30.2 }), last = await sold(n, 'last', 'Approved Almost A Month Ago', 'SQUARE', 65, { asked: 36, answered: 29.8 }), latish = await sold(n, 'tardy', 'Asked For On Day 33', 'SQUARE', 45, { asked: 12, answered: 10 });
      const p = await payouts(seller), no = await press(p, 'Ordinary Refund On Day 29'); check('F1', 'day 29 without a request: refunded as before', !no && (await get(young)).status === 'REFUNDED', no);
      await settle(p); await refused(p, ended, 'Approved Over A Month Ago', 'SQUARE', 'approved more than 30 days ago', 'desk-light', 'approval-too-old');
      await refused(p, latish, 'Asked For On Day 33', 'SQUARE', 'approved, but asked for after the 30 days', 'desk-light', '');
      const ok = await press(p, 'Approved Almost A Month Ago'); check('F1', 'approved 29.8 days ago: refunded', !ok && (await get(last)).status === 'REFUNDED' && square(last).length === 1, ok); await p.close();
      const o = await open(seller, '/organizer/orders'), li = o.locator('#returns li').filter({ hasText: 'Approved Over A Month Ago' }); await li.waitFor({ timeout: 20000 }); const t = flat(await li.innerText());
      check('F2', 'Orders says that the time to refund it here is over, and what to do', t.includes(`It could be refunded on Payouts until ${day(Date.now() - 0.2 * D)}. Refund it in your Square Dashboard now, or hand back the cash.`), t);
      const t33 = flat(await o.locator('#returns li').filter({ hasText: 'Asked For On Day 33' }).innerText()), [ap, un] = [t33.match(/Approved ([\d/]+)\./)?.[1], t33.match(/until ([\d/]+)/)?.[1]];
      check('F2', 'approved after the time to refund it here was over: the text gives no date before the approval', !un || new Date(un) >= new Date(ap), t33);
      await shoot(o, 'F2-time-over-desk-light', { full: false, at: li }); await o.close();
      const strange = await open(shopper, '/'), mine = await sold(n, 'mine', 'Not For The Shopper', 'CASH', 31, { asked: 2, answered: 0.1 }), r = await call(strange, 'POST', `/stripe/refund/${mine}`); check('F3', 'the shopper cannot refund it themselves', r.status === 403 && (await get(mine)).status === 'PAID', `${r.status} ${r.data?.message}`); await strange.close();
    });
    if (i === 0) await step('F4', 'an approved return below the latest 100 sales', async () => {
      const id = await sold(n, 'deep', 'Old Clock Under A Hundred Sales', 'SQUARE', 45, { asked: 16, answered: 10 });
      await db.purchase.createMany({ data: Array.from({ length: 100 }, (_, k) => ({ id: `qa-new-${n}-${k}`, amount: 1, platformFeeAmount: 0.75, status: 'PAID', saleId: `cqartshop${n}`.padEnd(25, '0'), createdAt: new Date(Date.now() - H), processor: 'SQUARE', squarePaymentId: `qa-new-${n}-${k}` })) });
      const p = await payouts(seller), count = await p.locator(`${EARN} tbody tr`).count(), t = await text(p);
      check('F4', 'it is listed after the latest 100, and the note says so', (await line(p, 'Old Clock Under A Hundred Sales').count()) === 1 && count > 100 && /Showing your latest 100 items and any older one with a return approved in the last 30 days\./.test(t), `${count} rows`);
      await L.pix(p, 'F4-older-approved-desk-light', line(p, 'Old Clock Under A Hundred Sales'));
      const no = await press(p, 'Old Clock Under A Hundred Sales'); check('F4', 'and can be refunded there', !no && (await get(id)).status === 'REFUNDED' && square(id).length === 1, no); await p.close();
    });
    // The FAQ sends sellers to the Refund button on Orders too: an order that still has to be handed over.
    if (i === 0 || i === 3) await step('F5', `a late refund from the Orders page ${tag}`, async () => {
      const title = `Ladder To Be Picked Up ${n}`, id = await sold(n, 'orders', title, 'SQUARE', 31, { asked: 2, answered: 0.1 }), no = await sold(n, 'ordersno', `Stepstool To Be Picked Up ${n}`, 'SQUARE', 31);
      await db.purchase.updateMany({ where: { id: { in: [id, no] } }, data: { deliveryMethod: 'LOCAL_PICKUP' } });
      const p = await watched(seller, '/organizer/orders'), row = (t) => p.locator('div.border-b').filter({ hasText: t }).filter({ has: p.getByRole('button', { name: 'Refund', exact: true }) }).last();
      const go = async (t) => { await row(t).getByRole('button', { name: 'Refund', exact: true }).click(); const b = p.locator('div.fixed.inset-0').filter({ has: p.getByRole('button', { name: 'Cancel' }) }).last(); await b.waitFor({ timeout: 6000 }); await b.getByRole('button', { name: 'Refund', exact: true }).click(); await p.waitForTimeout(1200); return (await b.count()) ? flat(await b.innerText()) : ''; };
      await row(title).waitFor({ timeout: 20000 }); await settle(p);
      const said = await go(`Stepstool To Be Picked Up ${n}`); check('F5', `Orders, day 31 without a request: refused with the same words ${tag}`, said.includes(`${DASH} ${INSTEAD.SQUARE}`) && (await get(no)).status === 'PAID' && !square(no).length, said);
      await shoot(p, `F5-orders-refused-${tag}`, { full: false }); await p.locator('div.fixed.inset-0').getByRole('button', { name: 'Cancel' }).last().click();
      const left = await go(title); check('F5', `Orders, day 31 with an approved request: refunded once ${tag}`, !left && (await get(id)).status === 'REFUNDED' && (await get(id)).refundedAmount === 40 && square(id).length === 1, left); await p.close();
    });
    await shopper.close(); await seller.close();
  }
});
