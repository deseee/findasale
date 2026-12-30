// PR 135: the support chat, return requests, consignor links and the consign form get past the CSRF check, also on a page left
// open so long that its csrf-token cookie is gone. With QA_SIDE=main the same clicks run against main and must show the fault.
const fs = require('fs');
const path = require('path');
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
const { db, OUT, BASE, CONFIGS, context, open, settle, shoot, pix, check, step, main, text, signIn, call, expected } = L;
const MAIN = process.env.QA_SIDE === 'main';
const P = MAIN ? 'main-' : '';
L.VIEWS.desk.width = 1440;
expected.push(/^500 GET \/api\/geocode\?/, /^500 POST \/api\/support\/chat/, /^503 POST \/api\/consignors\/portal\/[^/]+\/square\/start/);
const lines = (f) => { try { return fs.readFileSync(path.join(OUT, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const asked = (q) => lines('questions.jsonl').filter((x) => x.q === q).length;
const mails = (re) => lines('mails.jsonl').filter((x) => re.test(x.subject)).length;

/** A page whose writes, answers and visits to the login page are written down. */
async function start(ctx, url) {
  const page = await ctx.newPage();
  L.watch(page, ctx.tag); await W.listen(page);
  page.posts = []; page.logins = 0;
  page.on('response', async (r) => {
    const q = r.request();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(q.method()) || !/\/api\//.test(r.url())) return;
    page.posts.push({ m: q.method(), p: new URL(r.url()).pathname, s: r.status(), token: !!q.headers()['x-csrf-token'] });
  });
  page.on('framenavigated', (f) => { if (f === page.mainFrame() && /\/login/.test(f.url())) page.logins += 1; });
  page.on('dialog', (d) => { page.question = d.message(); d.accept().catch(() => {}); });
  await open(ctx, url, { page });
  return page;
}
/** "403 without token, 200 with token" for the writes to one address since `from`. */
const answers = (page, re, from = 0) => page.posts.slice(from).filter((x) => re.test(x.p));
const say = (a) => a.map((x) => `${x.m} ${x.s}${x.token ? ' with token' : ' without token'}`).join(', ') || 'nothing sent';
const statuses = (a) => a.map((x) => x.s).join(',');
/** Takes the csrf-token cookie away in the very moment of the click, before the page reads it. Background calls cannot bring it back in time. */
const loseToken = (page, event) => page.evaluate((event) => document.addEventListener(event, () => { document.cookie = 'csrf-token=; Max-Age=0; path=/'; }, { capture: true, once: true }), event);
const hasToken = async (ctx) => (await ctx.cookies()).some((c) => c.name === 'csrf-token');

/* ---------- A. the support chat ---------- */
const CHAT = /\/support\/chat$/;
async function openChat(ctx) {
  const page = await start(ctx, '/support');
  await page.getByRole('button', { name: /Chat with Support/ }).click();
  await page.getByPlaceholder('Type your question...').waitFor();
  return page;
}
async function ask(page, q, { lose = false } = {}) {
  const from = page.posts.length, said = (await W.said(page)).length;
  await page.getByPlaceholder('Type your question...').fill(q);
  if (lose) await loseToken(page, 'submit');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.waitForTimeout(150);
  await page.waitForFunction(() => !/Thinking\.\.\./.test(document.body.innerText), null, { timeout: 30000 });
  await page.waitForTimeout(400);
  return {
    sent: answers(page, CHAT, from), reached: asked(q),
    replies: await page.locator('[class*="chatMessage"][class*="assistant"]').allInnerTexts(),
    left: await page.locator('[class*="requestsLeft"]').innerText(),
    error: (await page.locator('[class*="chatError"]').allInnerTexts()).join(' / '),
    inView: await page.evaluate(() => { const box = document.querySelector('[class*="chatMessages"]'), last = [...box.querySelectorAll('[class*="chatMessage"]')].pop(); const a = box.getBoundingClientRect(), b = last?.getBoundingClientRect(); return b ? { ok: b.top >= a.top - 2 && b.top < a.bottom - 20, text: `the newest message starts ${Math.round(b.top - a.top)}px below the top of a list ${Math.round(a.height)}px high, scrolled ${Math.round(box.scrollTop)} of ${box.scrollHeight - box.clientHeight}` } : { ok: false, text: 'no message' }; }),
    popups: (await W.said(page)).slice(said).split(' || ').filter((s) => /Rate limited|wait|limit/i.test(s)),
  };
}
async function chat(ctx, tag, i) {
  await step('A1', `support chat ${tag}`, async () => {
    const page = await openChat(ctx);
    const q1 = `How do I close a sale early? (${tag})`, q2 = `Which plan do I have? (${tag})`, q3 = `Can I reopen a sale? (${tag})`;
    const a = await ask(page, q1);
    await shoot(page, `${P}A1-chat-answer-${tag}`, { full: false, at: '[class*="chatWidget"]' });
    if (MAIN) {
      check('E1', `main: the question of a TEAMS organizer never arrives ${tag}`, statuses(a.sent) === '403' && !a.sent[0].token && a.reached === 0 && a.replies.length === 0, `${say(a.sent)} ; questions that reached the assistant ${a.reached} ; the page says: ${a.error} ; ${a.left}`);
      const raw = await page.evaluate(async () => { const r = await fetch('/api/support/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"message":"raw"}' }); return `${r.status} ${await r.text()}`; });
      check('E1', `main: the server's own words ${tag}`, /^403 .*CSRF/.test(raw), raw);
      await page.close(); return;
    }
    check('A1', `a TEAMS organizer asks and gets the answer ${tag}`, statuses(a.sent) === '200' && a.sent[0].token && a.reached === 1 && a.replies.length === 1 && /Close Early/.test(a.replies[0]) && !a.error, `${say(a.sent)} ; reached ${a.reached} ; ${a.replies[0]?.replace(/\n/g, ' ').slice(0, 200)}`);
    check('A1', `the count goes down ${tag}`, a.left === '19 requests left today', a.left);
    check('A1n', `marks such as ** in an answer ${tag}`, null, a.replies[0]);
    const b = await ask(page, q2, { lose: true });
    check('A2', `after an hour (cookie gone) the question still goes through, once ${tag}`, statuses(b.sent) === '403,200' && !b.sent[0].token && b.sent[1].token && b.reached === 1 && b.replies.length === 2 && b.replies[1].includes(q2) && !b.error && b.left === '18 requests left today', `${say(b.sent)} ; reached the assistant ${b.reached} time(s) ; answers on the page ${b.replies.length} ; ${b.left} ; error "${b.error}"`);
    check('A2', `the cookie is back afterwards ${tag}`, await hasToken(ctx));
    const c = await ask(page, q3);
    check('A2', `the next question needs one request again ${tag}`, statuses(c.sent) === '200' && c.reached === 1 && c.left === '17 requests left today', `${say(c.sent)} ; ${c.left}`);
    check('A9', `the answer to the third question is in sight without scrolling ${tag}`, c.inView.ok, c.inView.text);
    await shoot(page, `A2-chat-after-an-hour-${tag}`, { full: false, at: '[class*="chatWidget"]' });
    await L.readable(page, 'A3', `chat texts can be read ${tag}`, '[class*="chatWidget"]', [/^Support Chat/, /^To close a sale/]);
    if (i === 0) {
      // Without the header, or with a wrong one, the server still refuses. Nothing reaches the assistant.
      const before = lines('questions.jsonl').length;
      const raw = await page.evaluate(async () => { const go = async (h) => { const r = await fetch('/api/support/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: '{"message":"raw"}' }); return `${r.status} ${await r.text()}`; }; return [await go({}), await go({ 'x-csrf-token': 'wrong' })]; });
      check('E2', 'on the PR the server still refuses the same request without the header, and with a wrong one', raw.every((r) => /^403 .*CSRF_FAILED/.test(r)) && lines('questions.jsonl').length === before, raw.join(' ; '));
      // A server that keeps refusing: one more try, then its words, and no endless repeating.
      await page.route('**/api/support/chat', (r) => { const h = { ...r.request().headers() }; delete h['x-csrf-token']; return r.continue({ headers: h }); });
      const s = await ask(page, 'header always lost'); await page.unroute('**/api/support/chat');
      check('E2', 'when the check keeps refusing the page tries once more and then stops', statuses(s.sent) === '403,403' && s.reached === 0 && /CSRF token validation failed/.test(s.error), `${say(s.sent)} (the header is taken off on the way) ; reached ${s.reached} ; ${s.error}`);
      const f = await ask(page, 'break now please');
      check('A4', 'a fault at the assistant shows the server\'s words', /Something went wrong\. Please try again shortly or email support@finda\.sale/.test(f.error), `${say(f.sent)} ; ${f.error} ; tries at the assistant ${f.reached}`);
      await shoot(page, `A4-chat-fault-${tag}`, { full: false, at: '[class*="chatWidget"]' });
      await page.reload(); await settle(page); await page.getByRole('button', { name: /Chat with Support/ }).click();
      check('A5n', 'what the counter says after a reload (4 of 20 used)', null, await page.locator('[class*="requestsLeft"]').innerText());
    }
    check('A1', `never sent to the login page ${tag}`, page.logins === 0);
    await page.close();
  });
}
async function noChat(ctx, who, tag) {
  await step('A6', `support page, ${who} ${tag}`, async () => {
    const page = await start(ctx, '/support');
    await page.getByText('Available for PRO and TEAMS subscribers').waitFor({ timeout: 15000 });
    const box = await page.locator('[class*="upgradePrompt"]').innerText();
    check('A6', `${who}: the upgrade offer, no chat, no false text ${tag}`, (await page.getByRole('button', { name: /Chat with Support/ }).count()) === 0 && !/limit|failed|error|CSRF/i.test(box) && page.logins === 0, box.replace(/\n+/g, ' | '));
    await shoot(page, `${P}A6-support-${who.replace(/ /g, '-')}-${tag}`, { full: false, at: '[class*="upgradePrompt"]' });
    if (who === 'SIMPLE') {
      const r = await call(page, 'POST', '/support/chat', { message: `simple ${tag}` });
      check('A6', `the server refuses a SIMPLE organizer with its own words ${tag}`, r.status === 403 && r.data?.upgrade === true && asked(`simple ${tag}`) === 0, `${r.status} ${JSON.stringify(r.data)}`);
    }
    await page.getByRole('button', { name: 'Upgrade Now' }).click();
    await page.waitForURL(/\/pricing/, { timeout: 20000 }).catch(() => {});
    check('A6', `Upgrade Now opens the plans ${tag}`, /\/pricing/.test(page.url()), page.url().replace(BASE, ''));
    await page.close();
  });
}
/** Two organizers, two sizes: 10 questions an hour and 20 a day. The backend's clock is moved on in between. */
async function limits() {
  await step('A7', 'the limits', async () => {
    const people = [];
    for (const [role, view, theme] of [['teams', 'desk', 'light'], ['draft1', 'phone', 'dark']]) {
      await (await signIn(role, view, theme)).ctx.close();
      const ctx = await context(view, theme, role);
      people.push({ role, tag: `${view}-${theme}`, ctx, page: await openChat(ctx) });
    }
    const round = async (from, to, note) => { for (const p of people) for (let n = from; n <= to; n++) { const r = await ask(p.page, `${p.role} question ${n}`, { lose: note && n === from }); if (r.reached !== 1 || r.error) check('A7', `question ${n} of ${p.role}`, false, `${say(r.sent)} ; ${r.error}`); if (n === from && note) p.first = r; p.last = r; } };
    const later = async (min) => { fs.writeFileSync(path.join(OUT, 'clock'), String(min * 60000)); await people[0].page.waitForTimeout(1200); };
    await round(1, 10);
    for (const p of people) {
      const r = await ask(p.page, `${p.role} question 11 too soon`);
      check('A7', `the 11th question in an hour: the server's words, no answer ${p.tag}`, /That is a lot of questions in one hour/.test(r.error) && statuses(r.sent) === '429' && r.reached === 0, `${say(r.sent)} ; ${r.error} ; ${r.left}`);
      check('A7', `no pop-up that says something else (hourly limit) ${p.tag}`, !r.popups.length, r.popups.join(' / '));
      await shoot(p.page, `A7-hourly-limit-${p.tag}`, { full: false, at: '[class*="chatError"]' });
    }
    await later(61); await round(11, 20, true);
    for (const p of people) {
      check('A8', `more than an hour later, sign-in and cookie both old: the question goes through once ${p.tag}`, p.first.reached === 1 && !p.first.error && p.page.logins === 0, `${say(p.first.sent)} ; ${p.first.left}`);
      check('A8', `after 20 questions the counter is at 0 ${p.tag}`, p.last.left === '0 requests left today', p.last.left);
    }
    await later(122);
    for (const p of people) {
      const r = await ask(p.page, `${p.role} question 21`);
      check('A8', `the 21st question of a day: the server's words ${p.tag}`, r.error === 'Chat limit reached (20 per day). Please try again tomorrow.' && r.reached === 0 && r.left === '0 requests left today', `${say(r.sent)} ; ${r.error} ; ${r.left}`);
      check('A8', `no pop-up that says something else (daily limit) ${p.tag}`, !r.popups.length, r.popups.join(' / '));
      await shoot(p.page, `A8-daily-limit-${p.tag}`, { full: false, at: '[class*="chatError"]' });
      await p.ctx.close();
    }
  });
}

/* ---------- B. a return request from the receipt card ---------- */
const RETURN = /\/returns\/request$/;
const MODAL = '[aria-labelledby="return-request-modal-title"]';
const rows = (id) => db.returnRequest.findMany({ where: { purchaseId: id } });
const cardOf = (page, title) => page.locator('div.shadow-sm').filter({ hasText: title }).filter({ hasText: 'Receipt' }).last();
async function request(page, title, reason, { lose = false } = {}) {
  await cardOf(page, title).getByRole('button', { name: 'Request Return' }).click();
  await page.locator(MODAL).waitFor();
  const from = page.posts.length, said = (await W.said(page)).length;
  await page.locator('#reason').fill(reason);
  if (lose) await loseToken(page, 'submit');
  await page.getByRole('button', { name: 'Submit Return' }).click();
  await page.waitForTimeout(200);
  await page.waitForFunction(() => !/Submitting\.\.\./.test(document.body.innerText), null, { timeout: 20000 });
  await page.waitForTimeout(600);
  const open = await page.locator(MODAL).count();
  return { sent: answers(page, RETURN, from), open, error: open ? (await page.locator('#reason-error').allInnerTexts()).join('') : '', said: (await W.said(page)).slice(said) };
}
async function returns(ctx, n, tag, theme) {
  await step('B1', `return request ${tag}`, async () => {
    const page = await start(ctx, '/shopper/history');
    await page.getByRole('button', { name: 'Receipts', exact: true }).click();
    await cardOf(page, `Walnut Side Table ${n}`).waitFor({ timeout: 20000 }); await settle(page);
    await shoot(page, `${P}B0-receipts-${tag}`, { full: false, at: cardOf(page, `Walnut Side Table ${n}`) });
    if (MAIN) {
      const r = await request(page, `Walnut Side Table ${n}`, 'One leg is loose.');
      await shoot(page, `main-B1-return-refused-${tag}`, { full: false });
      check('E3', `main: a return request is refused by the CSRF check and nothing is stored ${tag}`, statuses(r.sent) === '403' && !r.sent[0].token && (await rows(`qa-buy-a${n}`)).length === 0, `${say(r.sent)} ; ${r.error} ; rows ${(await rows(`qa-buy-a${n}`)).length}`);
      await page.close(); return;
    }
    // The empty form first, and how it reads.
    await cardOf(page, `Walnut Side Table ${n}`).getByRole('button', { name: 'Request Return' }).click();
    await page.locator(MODAL).waitFor();
    await page.getByRole('button', { name: 'Submit Return' }).click();
    check('B1', `an empty reason is refused before anything is sent ${tag}`, (await page.locator('#reason-error').innerText()) === 'Please provide a reason for the return' && !answers(page, RETURN).length);
    await L.readable(page, 'B2', `the return window can be read ${tag}`, MODAL, [/Request Return/, /Walnut Side Table/, /Reason for Return/, /Please provide a reason/, /Cancel/, /Submit Return/]);
    await page.locator('#reason').fill('One leg is loose and the top has a crack that the photos did not show.');
    await shoot(page, `B2-return-window-${tag}`, { full: false });
    const ph = await page.evaluate(() => { const e = document.querySelector('#reason'); return `text ${getComputedStyle(e).color} on ${getComputedStyle(e).backgroundColor}, placeholder ${getComputedStyle(e, '::placeholder').color}`; });
    check('B2n', `colours of the text box ${tag}`, null, ph);
    await page.getByRole('button', { name: 'Cancel' }).click();
    const seen = (await text(page));
    const r = await request(page, `Walnut Side Table ${n}`, 'One leg is loose.');
    await shoot(page, `B1-after-sending-${tag}`, { full: false });
    let kept = await rows(`qa-buy-a${n}`);
    check('B1', `the request is stored exactly once with its reason ${tag}`, statuses(r.sent) === '201' && r.sent[0].token && !r.open && kept.length === 1 && kept[0].reason === 'One leg is loose.' && kept[0].status === 'PENDING', `${say(r.sent)} ; rows ${kept.length} ; window open ${r.open}`);
    const after = await text(page);
    const fresh = after.split('\n').filter((l) => l.trim() && !seen.includes(l.trim()));
    check('B3', `the shopper is told that the request was sent ${tag}`, /request (was |has been )?(sent|submitted|received)|return requested|we got your/i.test(r.said + fresh.join(' ')), `new on the page: ${fresh.join(' | ') || 'nothing'} ; pop-ups: ${r.said || 'none'} ; tab says ${after.match(/Returns \(\d+\)/)?.[0]} ; the card still offers "Request Return": ${await cardOf(page, `Walnut Side Table ${n}`).getByRole('button', { name: 'Request Return' }).count()}`);
    const twice = await request(page, `Walnut Side Table ${n}`, 'Asking again.');
    kept = await rows(`qa-buy-a${n}`);
    check('B4', `asking twice for one purchase: still one row ${tag}`, statuses(twice.sent) === '400' && kept.length === 1, `${say(twice.sent)} ; rows ${kept.length} ; the window says: ${twice.error}`);
    await page.getByRole('button', { name: 'Cancel' }).click();
    const late = await request(page, `Copper Tea Kettle ${n}`, 'The lid does not fit.', { lose: true });
    kept = await rows(`qa-buy-b${n}`);
    check('B5', `after an hour (cookie gone) the request still goes through, one row ${tag}`, statuses(late.sent) === '403,201' && !late.sent[0].token && late.sent[1].token && !late.open && kept.length === 1, `${say(late.sent)} ; rows ${kept.length}`);
    // Bought at a sale that ended ten days ago: the window is 48 hours after the end.
    const no = await request(page, `Ship Model in Glass ${n}`, 'The glass is cracked.');
    kept = await rows(`qa-buy-c${n}`);
    check('B6', `outside the return window: refused, nothing stored, the server's words shown ${tag}`, statuses(no.sent) === '400' && kept.length === 0 && /return window closed/.test(no.error), `${say(no.sent)} ; rows ${kept.length} ; ${no.error}`);
    await L.readable(page, 'B2', `the refusal can be read ${tag}`, '#reason-error', [/Cannot create return request/]);
    await shoot(page, `B6-return-refused-${tag}`, { full: false });
    await page.getByRole('button', { name: 'Cancel' }).click();
    const old = cardOf(page, `Porcelain Clock ${n}`);
    check('B7', `a purchase of 61 days ago offers no return ${tag}`, (await old.getByRole('button', { name: 'Request Return' }).count()) === 0 && /Return window has closed/.test(await old.innerText()));
    await page.reload(); await settle(page);
    const tab = page.getByRole('button', { name: /^Returns \(/ });
    await page.getByRole('button', { name: 'Returns (2)' }).waitFor({ timeout: 10000 }).catch(() => {});
    const count = await tab.innerText(); await tab.click(); await page.waitForTimeout(400);
    const list = await text(page);
    check('B8', `after a reload both requests are under Returns ${tag}`, count === 'Returns (2)' && /One leg is loose\./.test(list) && /The lid does not fit\./.test(list), count);
    await shoot(page, `B8-returns-tab-${tag}`, { full: false, at: page.getByText('One leg is loose.') });
    check('B1', `never sent to the login page ${tag}`, page.logins === 0);
    await page.close();
  });
}

/* ---------- C. signed out, no cookies at all ---------- */
/** One click of someone the site has never given a cookie: every cookie goes, the token once more at the click itself. */
async function bare(ctx, page, button, re, event = 'click') {
  const from = page.posts.length;
  await ctx.clearCookies(); await loseToken(page, event);
  const none = (await ctx.cookies()).length;
  await button.click();
  await page.waitForTimeout(300); await settle(page, 900);
  return { sent: answers(page, re, from), none };
}
async function portal(view, theme, n, tag) {
  const ctx = await context(view, theme), url = `/consignor/portal/qa-portal-token-${n}`;
  await step('C1', `consignor portal ${tag}`, async () => {
    const page = await start(ctx, url);
    await page.getByRole('button', { name: 'Review Agreement' }).click();
    const agree = page.getByRole('button', { name: 'I Agree' });
    await shoot(page, `${P}C1-agreement-${tag}`, { full: false, at: agree });
    const a = await bare(ctx, page, agree, /\/agreement\/accept$/);
    const con = () => db.consignor.findUnique({ where: { id: `qa-con${n}` }, include: { terms: true } });
    let c = await con();
    const here = () => page.url().replace(BASE, '') === url && page.logins === 0;
    if (MAIN) {
      await shoot(page, `main-C1-agreement-refused-${tag}`, { full: false, at: agree });
      check('E4', `main: the agreement cannot be accepted ${tag}`, a.sent.some((x) => x.s === 403) && !a.sent.some((x) => x.s < 300) && !c.agreementAcceptedAt, `${say(a.sent)} ; stored ${c.agreementAcceptedAt} ; the page says: ${(await text(page)).match(/Could not record[^\n]*|CSRF[^\n]*/)?.[0]}`);
      await page.close(); return;
    }
    check('C1', `the agreement is accepted once, stored, no login page ${tag}`, a.none === 0 && statuses(a.sent) === '403,200' && !!c.agreementAcceptedAt && c.terms.filter((t) => t.acceptedAt).length === 1 && here() && /✓ Accepted on/.test(await text(page)), `cookies before the click ${a.none} ; ${say(a.sent)} ; accepted rows ${c.terms.filter((t) => t.acceptedAt).length} ; ${page.url().replace(BASE, '')}`);
    await shoot(page, `C1-agreement-accepted-${tag}`, { full: false, at: page.getByText(/✓ Accepted on/) });
    const again = page.getByRole('button', { name: 'Check again' });
    const b = await bare(ctx, page, again, /\/square\/refresh$/);
    check('C2', `Check again asks for the Square status and stays on the page ${tag}`, statuses(b.sent) === '403,200' && here() && /finish activating your Square account/.test(await text(page)), `${say(b.sent)} ; ${page.url().replace(BASE, '')}`);
    const had = mails(new RegExp(`Connie Consignor ${n} made a data request`));
    const d = await bare(ctx, page, page.getByRole('button', { name: 'Ask for my data to be removed' }), /\/data-removal-request$/);
    const got = mails(new RegExp(`Connie Consignor ${n} made a data request`));
    check('C3', `the data removal request is mailed to the organizer once ${tag}`, statuses(d.sent) === '403,202' && got - had === 1 && here() && /Your request was sent to your organizer/.test(await text(page)), `${say(d.sent)} ; mails ${got - had} ; asked "${page.question}"`);
    await shoot(page, `C3-data-removal-${tag}`, { full: false, at: page.getByText('Your request was sent to your organizer') });
    const e = await bare(ctx, page, page.getByRole('button', { name: 'Disconnect Square' }), /\/square\/disconnect$/);
    c = await con();
    check('C4', `Disconnect Square works once and is stored ${tag}`, statuses(e.sent) === '403,200' && c.squareAccountId === null && here() && /Square was disconnected/.test(await text(page)), `${say(e.sent)} ; account on file ${c.squareAccountId}`);
    const f = await bare(ctx, page, page.getByRole('button', { name: 'Connect Square', exact: true }), /\/square\/start$/);
    check('C5', `Connect Square gets past the check; without a Square app here the server says so ${tag}`, statuses(f.sent) === '403,503' && here(), `${say(f.sent)} ; ${(await text(page)).match(/[^\n]*(unavailable|not available|Could not|try again)[^\n]*/i)?.[0]}`);
    await shoot(page, `C5-square-card-${tag}`, { full: false, at: '#square-payouts, h2:has-text("Get paid through Square")' });
    await page.reload(); await settle(page);
    check('C1', `after a reload the agreement is still accepted ${tag}`, (await page.getByRole('button', { name: 'Review Agreement' }).count()) === 0);
    await page.close();
  });
  await step('C6', `payout account link ${tag}`, async () => {
    if (MAIN) return;
    const page = await start(ctx, `/consignor/confirm-payout-account?code=${String(n).repeat(64)}`);
    const a = await bare(ctx, page, page.getByRole('button', { name: 'Confirm new account' }), /\/payout-account\/confirm$/);
    const c = await db.consignor.findUnique({ where: { id: `qa-pay${n}` } });
    check('C6', `the mailed link confirms the new payout account ${tag}`, statuses(a.sent) === '403,200' && c.squareAccountId === `QANEW${n}` && /Your new payout account is confirmed/.test(await text(page)) && page.logins === 0, `${say(a.sent)} ; account ${c.squareAccountId}`);
    await shoot(page, `C6-payout-confirmed-${tag}`, { full: false }); await page.close();
  });
  await step('C7', `consign form ${tag}`, async () => {
    const page = await start(ctx, '/consign/qa-intake-link-token'), email = `qa-bring${n}@example.com`;
    await page.getByLabel('Name', { exact: true }).fill(`Bea Bringer ${n}`); await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByLabel('What are you thinking of bringing?').fill('Two lamps and a rocking chair.');
    await shoot(page, `${P}C7-consign-form-${tag}`, { full: false });
    const a = await bare(ctx, page, page.getByRole('button', { name: 'Send Request' }), /\/consignor-intake\/[^/]+\/submit$/, 'submit');
    const kept = await db.consignorIntakeRequest.findMany({ where: { email } });
    if (MAIN) {
      check('E5', `main: the consign form cannot be sent ${tag}`, a.sent.some((x) => x.s === 403) && kept.length === 0, `${say(a.sent)} ; rows ${kept.length} ; the page says: ${(await text(page)).match(/Something went wrong[^\n]*|CSRF[^\n]*/)?.[0]}`);
      await shoot(page, `main-C7-consign-refused-${tag}`, { full: false, at: page.getByRole('button', { name: 'Send Request' }) });
    } else {
      check('C7', `the consign form is sent, one row stored, no login page ${tag}`, a.none === 0 && statuses(a.sent) === '403,201' && kept.length === 1 && kept[0].message === 'Two lamps and a rocking chair.' && /Request Sent/.test(await text(page)) && page.logins === 0, `cookies before the click ${a.none} ; ${say(a.sent)} ; rows ${kept.length} ; ${page.url().replace(BASE, '')}`);
      await shoot(page, `C7-consign-sent-${tag}`, { full: false });
    }
    await page.close();
  });
  await ctx.close();
}
/** Someone whose sign-in here ended long ago (the browser remembers there was one, no cookies are left) opens a consignor link. */
async function organizerTold() {
  await step('B9', 'the organizer hears of a return request', async () => {
    const n = await db.notification.findMany({ where: { userId: 'qa-owner' } });
    const stored = await db.returnRequest.count();
    check('B9', 'the organizer is told of the return requests (notice or mail)', n.some((x) => /return/i.test(x.title + x.body)) || mails(/return/i) > 0, `${stored} requests stored ; notices about a return ${n.filter((x) => /return/i.test(x.title + x.body)).length} of ${n.length} ; mails about a return ${mails(/return/i)} of ${lines('mails.jsonl').length}: ${lines('mails.jsonl').map((x) => x.subject).slice(0, 12).join(' | ')}`);
  });
}
async function former() {
  await step('C8', 'consignor link in a browser that was signed in once', async () => {
    const ctx = await context('phone', 'light');
    await ctx.addInitScript(() => { try { localStorage.setItem('fas_has_session', '1'); } catch {} });
    const page = await start(ctx, '/consignor/portal/qa-payout-token-1');
    await page.waitForTimeout(3000);
    const first = page.url().replace(BASE, '');
    let sent = [];
    if (!page.logins) { await page.getByRole('button', { name: 'Review Agreement' }).click(); sent = (await bare(ctx, page, page.getByRole('button', { name: 'I Agree' }), /\/agreement\/accept$/)).sent; }
    const c = await db.consignor.findUnique({ where: { id: 'qa-pay1' } });
    check(MAIN ? 'E6n' : 'C8', `${MAIN ? 'main: ' : ''}an old sign-in does not send the consignor to the login page`, MAIN ? null : page.logins === 0 && !!c.agreementAcceptedAt, `after opening: ${first} ; visits to the login page ${page.logins} ; ${say(sent)} ; accepted ${!!c.agreementAcceptedAt}`);
    await shoot(page, `${P}C8-former-sign-in-phone-light`, { full: false }); await ctx.close();
  });
}

/* ---------- D. an ordinary write ---------- */
async function editSale(ctx, n, tag) {
  await step('D1', `edit a sale ${tag}`, async () => {
    const id = `cqaevening${n}`.padEnd(25, '0');
    for (const [k, lose, want] of [['with its cookie', false, '200'], ['cookie gone', true, '403,200']]) {
      const page = await start(ctx, '/organizer/dashboard'); await W.edit(ctx, id, page);
      const before = await W.stored(id), title = `Evening Lantern Sale ${n} ${k}`;
      await page.locator('#edit-title').fill(title);
      if (lose) await loseToken(page, 'click');
      const from = page.posts.length, ok = await W.save(page), sent = answers(page, new RegExp(`/sales/${id}$`), from), after = await W.stored(id);
      if (MAIN && lose) {
        check('E7', `main: saving an edit on a page left open over an hour is refused ${tag}`, !ok && statuses(sent) === '403' && after.title === before.title, `${say(sent)} ; stored "${after.title}" ; pop-up: ${(await W.said(page)).match(/CSRF[^|]*/)?.[0]}`);
        await page.close(); continue;
      }
      check('D1', `save an edit, ${k} ${tag}`, ok && after.title === title && W.same({ ...after, title: '' }, { ...before, title: '' }) && statuses(sent) === want && page.logins === 0, `${say(sent)} ; stored "${after.title}" ; everything else unchanged ${W.same({ ...after, title: '' }, { ...before, title: '' })}`);
      await page.waitForTimeout(5000); await settle(page);
      const shown = [...new Set((await text(page)).match(new RegExp(`Evening Lantern Sale ${n}[^\\n]*`, 'g')) || [])].map((x) => x.replace(' has no items yet', ''));
      check('D2', `${MAIN ? 'main: ' : ''}the dashboard shows the new name after the save, ${k} ${tag}`, MAIN ? null : shown.length > 0 && shown.every((x) => x === title), `saved "${title}" ; on the dashboard 5 s later: ${[...new Set(shown)].join(' | ')}`);
      if (lose) await shoot(page, `D1-after-save-${tag}`, { full: false });
      await page.close();
    }
  });
}

main(async () => {
  for (const [i, [view, theme]] of CONFIGS.entries()) {
    const n = i + 1, tag = `${view}-${theme}`;
    await step('A0', `sign in ${tag}`, async () => { for (const r of [`org${n}`, `ret${n}`]) await (await signIn(r, view, theme)).ctx.close(); });
    const org = await context(view, theme, `org${n}`), shopper = await context(view, theme, `ret${n}`);
    await chat(org, tag, i);
    await returns(shopper, n, tag, theme);
    await portal(view, theme, n, tag);
    if (i === 0 || i === 3) await editSale(org, n, tag);
    if (!MAIN) {
      const anon = await context(view, theme); await noChat(anon, 'signed out', tag); await anon.close();
      if (i === 0) await (await signIn('simple', view, theme)).ctx.close();
      const simple = await context(view, theme, 'simple'); await noChat(simple, 'SIMPLE', tag); await simple.close();
    }
    await org.close(); await shopper.close();
  }
  await former();
  if (!MAIN) { await organizerTold(); await limits(); }
  console.log('QUESTIONS THAT REACHED THE ASSISTANT', lines('questions.jsonl').length, 'MAILS', lines('mails.jsonl').length);
});
