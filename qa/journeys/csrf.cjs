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
  await page.waitForTimeout(1100); // the list glides to the newest message
  const error = (await page.locator('[class*="chatError"]').allInnerTexts()).join(' / ');
  return {
    sent: answers(page, CHAT, from), reached: asked(q),
    replies: await page.locator('[class*="chatMessage"][class*="assistant"]').allInnerTexts(),
    left: await page.locator('[class*="requestsLeft"]').innerText(),
    error,
    inView: await page.evaluate(() => { const box = document.querySelector('[class*="chatMessages"]'), last = [...box.querySelectorAll('[class*="chatMessage"]')].pop(); const a = box.getBoundingClientRect(), b = last?.getBoundingClientRect(); return b ? { ok: b.top >= a.top - 2 && b.top < a.top + 60 + Math.max(0, a.height - b.height - 30), text: `the newest message starts ${Math.round(b.top - a.top)}px below the top of a list ${Math.round(a.height)}px high, scrolled ${Math.round(box.scrollTop)} of ${box.scrollHeight - box.clientHeight}` } : { ok: false, text: 'no message' }; }),
    popups: (await W.said(page)).slice(said).split(' || ').filter((s) => /Rate limited|wait|limit|a lot of/i.test(s) && s.trim() !== error.trim()),
    toasts: await page.locator('div.fixed.right-4 > div').allInnerTexts(),
    shown: await page.evaluate(() => (document.body.innerText.match(/Chat limit reached|a lot of questions|a lot of requests|Rate limited|Please wait/g) || []).length),
  };
}
/** Four long answers one after the other: marks drawn, newest answer read from its first line, the page itself stays put. */
async function longAnswers(page, tag) {
  for (let n = 1; n <= 4; n++) {
    const y = await page.evaluate(() => scrollY), r = await ask(page, `Long answer ${n} please (${tag})`);
    const moved = Math.abs((await page.evaluate(() => scrollY)) - y);
    check('A9', `long answer ${n}: its first line is in sight, the page does not jump ${tag}`, r.inView.ok && r.replies[r.replies.length - 1].startsWith(`Guide number ${n}`) && moved < 3, `${r.inView.text} ; page moved ${moved}px ; "${r.replies[r.replies.length - 1].slice(0, 40)}"`);
  }
  await shoot(page, `A9-long-answer-${tag}`, { full: false });
  const drawn = await page.evaluate(() => {
    const m = [...document.querySelectorAll('[class*="chatMessage"][class*="assistant"]')].pop(), list = m.parentElement, t = m.innerText;
    const p = [...m.querySelectorAll('p')].find((e) => /First line/.test(e.innerText)), li = m.querySelector('ol li');
    return {
      stars: /\*\*|\]\(|^#|^- /m.test(t), bold: [...m.querySelectorAll('strong')].map((e) => `${e.innerText}/${getComputedStyle(e).fontWeight}`), ol: [...m.querySelectorAll('ol')].map((e) => `${e.children.length} from ${e.start} ${getComputedStyle(e).listStyleType}`),
      ul: [...m.querySelectorAll('ul')].map((e) => `${e.children.length} ${getComputedStyle(e).listStyleType}`), number: li && getComputedStyle(li).display,
      lines: p && Math.round(p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight)), links: [...m.querySelectorAll('a')].map((a) => `${a.innerText} -> ${a.getAttribute('href')}${a.target ? ' ' + a.target + ' ' + a.rel : ''}`),
      html: m.querySelectorAll('script, img, u').length, raw: /<u>not html<\/u>/.test(t), wide: list.scrollWidth - list.clientWidth, out: Math.round(m.getBoundingClientRect().right - list.getBoundingClientRect().right),
    };
  });
  check('A10', `bold, numbered steps, lists, line breaks and links are drawn, no marks left, HTML stays text ${tag}`, !drawn.stars && drawn.bold.length >= 2 && drawn.bold.every((b) => /\/(600|700|bolder)$/.test(b)) && drawn.ol.join() === '6 from 1 decimal' && drawn.ul.some((u) => /^2 disc/.test(u)) && drawn.number === 'list-item' && drawn.lines >= 3 && drawn.html === 0 && drawn.raw && drawn.wide <= 0 && drawn.out <= 0, JSON.stringify(drawn));
  const gaps = await page.evaluate(() => { const c = [...[...document.querySelectorAll('[class*="chatMessage"][class*="assistant"]')].pop().children]; return c.slice(1).map((e, i) => `${c[i].tagName}>${e.tagName} ${Math.round(e.getBoundingClientRect().top - c[i].getBoundingClientRect().bottom)}`); });
  check('A10', `an empty line in the answer leaves a gap on the page (px between the parts) ${tag}`, gaps.every((g) => Number(g.split(' ')[1]) >= 5), gaps.join(', '));
  check('A10', `links: another site in a new tab, this site, an email address, and no script link ${tag}`, drawn.links.some((l) => /example\.com\/help _blank noopener/.test(l)) && drawn.links.some((l) => /-> \/organizer\/orders$/.test(l)) && drawn.links.some((l) => /-> mailto:support@finda\.sale$/.test(l)) && !drawn.links.some((l) => /javascript/i.test(l)), drawn.links.join(' ; '));
  await ask(page, `Marks (${tag})`);
  const m = await page.evaluate(() => {
    const e = [...document.querySelectorAll('[class*="chatMessage"][class*="assistant"]')].pop(), list = e.parentElement, top = (x) => x.getBoundingClientRect(), c = [...e.children], own = (q) => [...e.querySelectorAll(q)].map((x) => x.innerText.trim()), pre = e.querySelector('pre');
    return { text: e.innerText, below: own('ol > li > ul > li'), starts: [...e.querySelectorAll(':scope > ol')].map((o) => o.start), first: [...e.querySelectorAll(':scope > ul > li')].map((x) => x.firstChild.textContent.trim()), deeper: own(':scope > ul > li > ul > li'), code: pre?.innerText, preIn: pre && top(pre).right <= top(e).right - 8 && pre.scrollWidth <= pre.clientWidth, mono: pre && getComputedStyle(pre.querySelector('code') || pre).fontFamily, out: list.scrollWidth - list.clientWidth, inside: top(e).right <= top(list).right && e.scrollWidth <= e.clientWidth, indent: Math.round(top(e.querySelector('ol > li > ul > li')).left - top(e.querySelector('ol > li')).left), gaps: c.slice(1).map((x, i) => `${c[i].tagName}>${x.tagName} ${Math.round(top(x).top - top(c[i]).bottom)}`) };
  });
  check('A13', `a list in a step after an empty line, a list in a list and a block of code are drawn clean ${tag}`, m.below.join() === 'with your file,or with a link' && m.starts.join() === '1,2' && m.first.join() === 'the titles,the prices' && m.deeper.join() === 'no doubles' && /^title,price,description\n- \*\*lamp\*\*,5/.test(m.code) && !/`|csv/.test(m.text) && m.indent > 8 && /mono/i.test(m.mono), JSON.stringify({ ...m, text: undefined }));
  check('A13', `code and a 64-character string stay inside the bubble and the list ${tag}`, m.preIn && m.inside && m.out <= 0, `sideways ${m.out}`);
  check('A13', `gaps between all parts of that answer ${tag}`, m.gaps.every((g) => Number(g.split(' ')[1]) >= 5), m.gaps.join(', '));
  await shoot(page, `A13-marks-${tag}`, { full: false, at: '[class*="chatWidget"]' });
  await page.evaluate(() => { const l = document.querySelector('[class*="chatMessages"]'); l.scrollTop = l.scrollHeight; }); await page.waitForTimeout(300); await pix(page, `A13-marks-end-${tag}`);
  await L.readable(page, 'A3', `chat texts can be read, long answers ${tag}`, '[class*="chatWidget"]', [/^Guide number 4/, /Settings/, /questions left today/, /^✕$/]);
  const first = page.locator('[class*="chatMessage"][class*="user"]').first();
  await first.scrollIntoViewIfNeeded();
  check('A9', `older messages can be scrolled back to ${tag}`, await first.isVisible());
}
/** The page the other way round than the device. */
async function crossTheme(role, theme, tag) {
  await step('A11', `page ${theme}, device the other way ${tag}`, async () => {
    const device = theme === 'dark' ? 'light' : 'dark';
    for (const view of ['desk', 'phone']) {
      const ctx = await context(view, theme, role, { colorScheme: device }), page = await openChat(ctx), t = `${view}-page-${theme}-device-${device}`;
      await L.readable(page, 'A11', `empty chat ${t}`, '[class*="chatWidget"]', [/Welcome! How can we help/, /Up to 10 questions/]);
      await ask(page, `How do I close a sale? cross ${t}`);
      const c = await page.evaluate(() => { const lum = (e) => { const m = getComputedStyle(e).backgroundColor.match(/[\d.]+/g).map(Number); return Math.round((m[0] + m[1] + m[2]) / 3); }; const q = (s) => document.querySelector(s); return { dark: document.documentElement.classList.contains('dark'), device: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light', widget: lum(q('[class*="chatWidget"]')), header: lum(q('[class*="chatHeader"]')), answer: lum(q('[class*="assistant"]')), input: lum(q('[class*="chatInput"]')), footer: lum(q('[class*="chatFooter"]')) }; });
      const parts = [c.widget, c.header, c.answer, c.input, c.footer];
      check('A11', `every part of the chat follows the page, not the device ${t}`, c.dark === (theme === 'dark') && c.device === device && parts.every((v) => (theme === 'dark' ? v < 110 : v > 200)), JSON.stringify(c));
      await L.readable(page, 'A11', `chat ${t}`, '[class*="chatWidget"]', [/^To close a sale/, /questions left/]);
      await shoot(page, `A11-chat-${t}`, { full: false, at: '[class*="chatWidget"]' });
      await L.readable(page, 'A11n', `rest of the support page ${t}`, 'main');
      await longLink(page, t);
      await ctx.close();
    }
  });
}
/** Somebody pastes an address: of one of their sales, or one from a mail with a 64-letter code that has no place to break. */
async function longLink(page, tag, what = 'a sale link', words = 'My link https://finda.sale/organizer/edit-sale/cmf8x2k1p0001qz9d3hj7k2l4') {
  const look = () => page.evaluate(() => { const r = (s) => document.querySelector(s).getBoundingClientRect(), w = r('[class*="chatWidget"]'), b = r('[class*="chatSubmit"]'); return { screen: window.outerWidth || innerWidth, layout: document.documentElement.clientWidth, widget: [Math.round(w.left), Math.round(w.right)], send: Math.round(b.right) }; });
  const a = await look(), v = page.viewportSize().width, y = await page.evaluate(() => scrollY);
  await ask(page, words);
  const b = await look();
  check('A12', `${P}${what} in a question does not push the chat off the screen ${tag}`, b.widget[1] <= v && b.send <= v && b.widget[1] - b.widget[0] <= a.widget[1] - a.widget[0] + 1, `screen ${v} ; before ${JSON.stringify(a)} ; after ${JSON.stringify(b)} ; page scrolled from ${y} to ${await page.evaluate(() => scrollY)}`);
  await pix(page, `${P}A12-${what.replace(/\W+/g, '-')}-${tag}`);
  const reach = await page.evaluate(() => { const b = document.querySelector('[class*="chatSubmit"]'); b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2), l = document.querySelector('[class*="chatMessages"]'), m = [...document.querySelectorAll('[class*="chatMessage"][class*="user"]')].pop(), i = document.querySelector('[class*="chatInput"]').getBoundingClientRect(); return { hit: b.contains(hit), list: l.scrollWidth - l.clientWidth, bubble: m.scrollWidth - m.clientWidth, page: document.documentElement.scrollWidth - document.documentElement.clientWidth, input: Math.round(i.width) }; });
  if (!MAIN) check('A12', `${what}: Send can be pressed, nothing scrolls sideways ${tag}`, reach.hit && reach.list <= 0 && reach.bubble <= 0 && reach.page <= 0 && reach.input > 120, JSON.stringify(reach));
  if (what === 'a link with a long code') await longLink(page, tag, 'an unbroken word of 64 letters', 'W'.repeat(64));
  if (what === 'a sale link') await longLink(page, tag, 'a link with a long code', `This link fails https://finda.sale/reset-password?token=${'3f9a1c7be2d84056'.repeat(4)}`);
}
async function chat(ctx, tag, i) {
  await step('A1', `support chat ${tag}`, async () => {
    const page = await openChat(ctx);
    const q1 = `How do I close a sale early? (${tag})`, q2 = `Which plan do I have? (${tag})`, q3 = `Can I reopen a sale? (${tag})`;
    if (!MAIN) check('A5', `before the first question the counter names the limits and no number of its own ${tag}`, (await page.locator('[class*="requestsLeft"]').innerText()) === 'Up to 10 questions an hour and 20 a day', await page.locator('[class*="requestsLeft"]').innerText());
    const a = await ask(page, q1);
    await shoot(page, `${P}A1-chat-answer-${tag}`, { full: false, at: '[class*="chatWidget"]' });
    if (MAIN) {
      check('E1', `main: the question of a TEAMS organizer never arrives ${tag}`, statuses(a.sent) === '403' && !a.sent[0].token && a.reached === 0 && a.replies.length === 0, `${say(a.sent)} ; questions that reached the assistant ${a.reached} ; the page says: ${a.error} ; ${a.left}`);
      const raw = await page.evaluate(async () => { const r = await fetch('/api/support/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"message":"raw"}' }); return `${r.status} ${await r.text()}`; });
      check('E1', `main: the server's own words ${tag}`, /^403 .*CSRF/.test(raw), raw);
      await page.close(); return;
    }
    check('A1', `a TEAMS organizer asks and gets the answer ${tag}`, statuses(a.sent) === '200' && a.sent[0].token && a.reached === 1 && a.replies.length === 1 && /Close Early/.test(a.replies[0]) && !a.error, `${say(a.sent)} ; reached ${a.reached} ; ${a.replies[0]?.replace(/\n/g, ' ').slice(0, 200)}`);
    check('A1', `the count goes down ${tag}`, a.left === '19 questions left today', a.left);
    check('A1', `no marks such as ** in the answer ${tag}`, !/\*\*/.test(a.replies[0]), a.replies[0]);
    const b = await ask(page, q2, { lose: true });
    check('A2', `after an hour (cookie gone) the question still goes through, once ${tag}`, statuses(b.sent) === '403,200' && !b.sent[0].token && b.sent[1].token && b.reached === 1 && b.replies.length === 2 && b.replies[1].includes(q2) && !b.error && b.left === '18 questions left today', `${say(b.sent)} ; reached the assistant ${b.reached} time(s) ; answers on the page ${b.replies.length} ; ${b.left} ; error "${b.error}"`);
    check('A2', `the cookie is back afterwards ${tag}`, await hasToken(ctx));
    const c = await ask(page, q3);
    check('A2', `the next question needs one request again ${tag}`, statuses(c.sent) === '200' && c.reached === 1 && c.left === '17 questions left today', `${say(c.sent)} ; ${c.left}`);
    check('A9', `the answer to the third question is in sight without scrolling ${tag}`, c.inView.ok, c.inView.text);
    await shoot(page, `A2-chat-after-an-hour-${tag}`, { full: false, at: '[class*="chatWidget"]' });
    await L.readable(page, 'A3', `chat texts can be read ${tag}`, '[class*="chatWidget"]', [/^Support Chat/, /^To close a sale/]);
    await longAnswers(page, tag);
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
      const c0 = await page.locator('[class*="requestsLeft"]').innerText();
      check('A5', 'after a reload the counter claims no number it does not know', c0 === 'Up to 10 questions an hour and 20 a day', c0);
      const again = await ask(page, 'after the reload');
      check('A5', 'and the next answer brings the true number (10 of 20 used)', again.left === '10 questions left today', again.left);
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
      const r = await ask(p.page, `${p.role} question 11 too soon. It is a longer one, because a longer question has to be in full view as well: my sale ends on Sunday, some items are still here, and I would like to know what happens to them after that.`);
      check('A7', `the 11th question in an hour: the server's words, no answer ${p.tag}`, /That is a lot of questions in one hour/.test(r.error) && statuses(r.sent) === '429' && r.reached === 0, `${say(r.sent)} ; ${r.error} ; ${r.left}`);
      check('A7', `exactly one message, no pop-up (hourly limit) ${p.tag}`, !r.popups.length && !r.toasts.length && r.shown === 1, `${r.shown} on the page ; pop-ups ${r.popups.concat(r.toasts).join(' / ') || 'none'}`);
      check('A7', `the day's counter is not touched by the refusal ${p.tag}`, r.left === '10 questions left today', r.left);
      await L.readable(p.page, 'A7', `the hourly limit can be read ${p.tag}`, '[class*="chatWidget"]', [/a lot of questions/]);
      const cut = await p.page.evaluate(() => { const l = document.querySelector('[class*="chatMessages"]').getBoundingClientRect(), m = [...document.querySelectorAll('[class*="chatMessage"][class*="user"]')].pop().getBoundingClientRect(); return { below: Math.round(m.bottom - l.bottom), above: Math.round(l.top - m.top) }; });
      check('A7', `the refused question itself is in full view above the message ${p.tag}`, cut.below <= 0 && cut.above <= 0, `${cut.below}px of it below, ${cut.above}px above the edge of the list`);
      await shoot(p.page, `A7-hourly-limit-${p.tag}`, { full: false, at: '[class*="chatError"]' });
    }
    await later(61); await round(11, 20, true);
    for (const p of people) {
      check('A8', `more than an hour later, sign-in and cookie both old: the question goes through once ${p.tag}`, p.first.reached === 1 && !p.first.error && p.page.logins === 0, `${say(p.first.sent)} ; ${p.first.left}`);
      check('A8', `after 20 questions the counter is at 0 ${p.tag}`, p.last.left === '0 questions left today', p.last.left);
    }
    await later(122);
    for (const p of people) {
      const r = await ask(p.page, `${p.role} question 21`);
      check('A8', `the 21st question of a day: the server's words ${p.tag}`, r.error === 'Chat limit reached (20 per day). Please try again tomorrow.' && r.reached === 0 && r.left === '0 questions left today', `${say(r.sent)} ; ${r.error} ; ${r.left}`);
      check('A8', `exactly one message, no pop-up (daily limit) ${p.tag}`, !r.popups.length && !r.toasts.length && r.shown === 1, `${r.shown} on the page ; pop-ups ${r.popups.concat(r.toasts).join(' / ') || 'none'}`);
      await shoot(p.page, `A8-daily-limit-${p.tag}`, { full: false, at: '[class*="chatError"]' });
      await p.page.reload(); await settle(p.page); await p.page.getByRole('button', { name: /Chat with Support/ }).click();
      const c0 = await p.page.locator('[class*="requestsLeft"]').innerText(), r2 = await ask(p.page, `${p.role} question 22`);
      check('A8', `at the daily limit a reload claims no free questions; the next try says 0 ${p.tag}`, c0 === 'Up to 10 questions an hour and 20 a day' && r2.left === '0 questions left today' && r2.shown === 1 && r2.reached === 0, `${c0} -> ${r2.left} ; ${r2.error}`);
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
    const r = await request(page, `Walnut Side Table ${n}`, 'One leg is loose.');
    await shoot(page, `B1-after-sending-${tag}`, { full: false });
    let kept = await rows(`qa-buy-a${n}`);
    const told = await page.locator(MODAL).innerText();
    check('B1', `the request is stored exactly once with its reason ${tag}`, statuses(r.sent) === '201' && r.sent[0].token && kept.length === 1 && kept[0].reason === 'One leg is loose.' && kept[0].status === 'PENDING', `${say(r.sent)} ; rows ${kept.length}`);
    check('B3', `the shopper is told that the request was sent ${tag}`, /Return request sent/.test(told) && told.includes(`Olive Owner Sales has your request to return Walnut Side Table ${n}`), told.replace(/\n+/g, ' | '));
    await page.getByRole('button', { name: 'Done' }).click(); await page.waitForTimeout(500);
    const card = () => cardOf(page, `Walnut Side Table ${n}`);
    check('B4', `the card says "Return requested" and offers no second request ${tag}`, /Return requested \(/.test(await card().innerText()) && (await card().getByRole('button', { name: 'Request Return' }).count()) === 0, (await card().innerText()).replace(/\n+/g, ' | '));
    const twice = await call(page, 'POST', '/returns/request', { purchaseId: `qa-buy-a${n}`, reason: 'Asking again.' });
    kept = await rows(`qa-buy-a${n}`);
    check('B4', `asking twice past the page: refused, still one row ${tag}`, twice.status === 409 && twice.data.code === 'RETURN_ALREADY_REQUESTED' && kept.length === 1, `${twice.status} ${twice.data.message} ; rows ${kept.length}`);
    const late = await request(page, `Copper Tea Kettle ${n}`, 'The lid does not fit.', { lose: true });
    kept = await rows(`qa-buy-b${n}`);
    check('B5', `after an hour (cookie gone) the request still goes through, one row ${tag}`, statuses(late.sent) === '403,201' && !late.sent[0].token && late.sent[1].token && /Return request sent/.test(await page.locator(MODAL).innerText()) && kept.length === 1, `${say(late.sent)} ; rows ${kept.length}`);
    await page.getByRole('button', { name: 'Done' }).click();
    // Bought at a sale that ended ten days ago, and one of 60 days ago: the window is 48 hours after the end.
    for (const [k, title] of [['c', 'Ship Model in Glass'], ['d', 'Porcelain Clock']]) {
      const old = cardOf(page, `${title} ${n}`), said = await old.innerText(), no = await call(page, 'POST', '/returns/request', { purchaseId: `qa-buy-${k}${n}`, reason: 'Late.' });
      check('B6', `${title}: outside the window no button, the closing date is named, the server refuses too, nothing stored ${tag}`, (await old.getByRole('button', { name: 'Request Return' }).count()) === 0 && /The return window for this purchase closed on [A-Z][a-z]+ \d+, 20\d\d\./.test(said) && no.status === 400 && no.data.code === 'RETURN_WINDOW_CLOSED' && (await rows(`qa-buy-${k}${n}`)).length === 0, `${said.match(/The return window[^\n]*/)?.[0]} ; ${no.status} ${no.data?.code}`);
    }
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
    if (!MAIN) {
      const t = await text(page), line = t.match(/Your current preference on file:[^\n]*/)?.[0] || 'not found';
      const want = { 1: 'Unsold items will be returned to you. Items', 2: 'Unsold items will be donated on your behalf. Items', 3: 'Unsold items will be relisted for continued sale. Items', 4: 'with the organizer. Items' }[n];
      check('C9', `the agreement has one full stop after the unsold items ${tag}`, line.includes(want) && !/\.\s*\./.test(t.replace(/\.\.\./g, '')), line);
      await shoot(page, `C9-unsold-items-${tag}`, { full: false, at: page.getByText(/Your current preference on file/) });
    }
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
/** Six people behind one address use the consign form within the hour; somebody at another address is not held up. */
async function intakeLimit(view, theme, tag) {
  await step('C10', `consign form six times ${tag}`, async () => {
    const send = async (page, who) => {
      await page.getByLabel('Name', { exact: true }).fill(who); await page.getByLabel('Email', { exact: true }).fill(`${who.replace(/\W/g, '').toLowerCase()}@example.com`);
      const from = page.posts.length, said = (await W.said(page)).length;
      await page.getByRole('button', { name: 'Send Request' }).click();
      await page.waitForTimeout(300); await settle(page, 900);
      return { sent: statuses(answers(page, /\/submit$/, from)), said: (await W.said(page)).slice(said) };
    };
    const ctx = await context(view, theme), got = [];
    let page, r;
    for (let n = 1; n <= 6; n++) { page = await start(ctx, '/consign/qa-intake-link-token'); r = await send(page, `Lim Person ${tag} ${n}`); got.push(r.sent); if (n < 6) await page.close(); }
    const t = await text(page), words = 'Too many requests were sent from your connection. Please wait an hour and try again, or contact the organizer directly.';
    const toasts = await page.locator('div.fixed.right-4 > div').allInnerTexts();
    check('C10', `the sixth within an hour is refused and says so once, no pop-up ${tag}`, got.join() === '201,201,201,201,201,429' && t.split(words).length === 2 && !toasts.length && !/Rate limited|wait \d+ ?s/i.test(t + r.said), `${got.join()} ; the text shows ${t.split(words).length - 1} time(s) ; pop-ups ${toasts.join(' / ') || 'none'}`);
    check('C10', `what was typed is still there ${tag}`, (await page.getByLabel('Name', { exact: true }).inputValue()) === `Lim Person ${tag} 6`);
    await L.readable(page, 'C10', `the consign form with its refusal can be read ${tag}`, 'form', [/Too many requests were sent/]);
    await shoot(page, `C10-consign-limit-${tag}`, { full: false, at: page.getByText('Too many requests were sent') });
    await ctx.close();
    const other = await context(view, theme), p2 = await start(other, '/consign/qa-intake-link-token'), ok = await send(p2, `Other Address ${tag}`);
    check('C10', `someone at another address can still send it ${tag}`, ok.sent === '201', ok.sent); await other.close();
  });
}
/** Someone whose sign-in here ended long ago (the browser remembers there was one, no cookies are left) opens a consignor link. */
async function organizerTold() {
  await step('B9', 'the organizer hears of a return request', async () => {
    const n = await db.notification.findMany({ where: { userId: 'qa-owner' } });
    const stored = await db.returnRequest.count();
    check('B9', 'the organizer gets one notice and one mail for each of the 8 return requests', stored === n.filter((x) => /^Return request:/.test(x.title)).length && stored === mails(/^Return request:/) && stored === 8, `${stored} requests stored ; notices about a return ${n.filter((x) => /return/i.test(x.title + x.body)).length} of ${n.length} ; mails about a return ${mails(/return/i)} of ${lines('mails.jsonl').length}: ${lines('mails.jsonl').map((x) => x.subject).slice(0, 12).join(' | ')}`);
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
      // Every 100 ms from the moment the dashboard opens: what name does it show?
      const names = [], t0 = Date.now(); let first = null;
      while (Date.now() - t0 < 5000) {
        const now = [...new Set((await text(page)).match(new RegExp(`Evening Lantern Sale ${n}[^\\n]*`, 'g')) || [])].map((x) => x.replace(' has no items yet', ''));
        for (const x of now) if (!names.includes(x)) names.push(x);
        if (first === null && now.length && now.every((x) => x === title)) first = Date.now() - t0;
        await page.waitForTimeout(100);
      }
      const shown = [...new Set((await text(page)).match(new RegExp(`Evening Lantern Sale ${n}[^\\n]*`, 'g')) || [])].map((x) => x.replace(' has no items yet', ''));
      check('D2', `${MAIN ? 'main: ' : ''}the dashboard shows the new name after the save, ${k} ${tag}`, MAIN ? null : first !== null && first < 2000 && shown.length > 0 && shown.every((x) => x === title), `new name everywhere after ${first} ms ; names seen in 5 s: ${names.join(' | ')}`);
      if (lose) await shoot(page, `D1-after-save-${tag}`, { full: false });
      await page.close();
    }
  });
}

main(async () => {
  if (process.env.QA_LINK_ONLY) {
    await (await signIn('draft2')).ctx.close();
    for (const view of ['desk', 'phone']) { const ctx = await context(view, 'light', 'draft2'); await longLink(await openChat(ctx), `${view}-light`); await ctx.close(); }
    return;
  }
  for (const [i, [view, theme]] of CONFIGS.entries()) {
    const n = i + 1, tag = `${view}-${theme}`;
    await step('A0', `sign in ${tag}`, async () => { for (const r of [`org${n}`, `ret${n}`]) await (await signIn(r, view, theme)).ctx.close(); });
    const org = await context(view, theme, `org${n}`), shopper = await context(view, theme, `ret${n}`);
    await chat(org, tag, i);
    await returns(shopper, n, tag, theme);
    await portal(view, theme, n, tag);
    if (!MAIN || i === 0 || i === 3) await editSale(org, n, tag);
    if (!MAIN) {
      const anon = await context(view, theme); await noChat(anon, 'signed out', tag); await anon.close();
      if (i === 0) await (await signIn('simple', view, theme)).ctx.close();
      const simple = await context(view, theme, 'simple'); await noChat(simple, 'SIMPLE', tag); await simple.close();
    }
    await org.close(); await shopper.close();
  }
  await former();
  if (!MAIN) {
    await organizerTold();
    await intakeLimit('desk', 'light', 'desk-light'); await intakeLimit('phone', 'dark', 'phone-dark');
    for (const [who, th] of [['draft2', 'dark'], ['draft3', 'light']]) { await (await signIn(who)).ctx.close(); await crossTheme(who, th, ''); }
    await limits();
  }
  console.log('QUESTIONS THAT REACHED THE ASSISTANT', lines('questions.jsonl').length, 'MAILS', lines('mails.jsonl').length);
});
