// People in line when the sale goes away: the question the organizer reads, the one notice each person gets, what their
// pages say, for a deleted and for a cancelled sale; and what a member of the organizer's team reads on the line pages.
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
const { db, H, BASE, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call, pix, readable, expected } = L;
expected.push(/^500 GET \/api\/geocode\?/);
const LINE = 'cqaline000000000000000000', UP = 'cqalineup0000000000000000';
const flat = (s) => String(s).replace(/\s*\n+\s*/g, ' | ');
const short = (page) => page.url().replace(BASE, '');
const notices = async (r) => (await db.notification.findMany({ where: { userId: `qa-${r}`, type: 'sale_called_off_line' } }));
const start = async (org, id) => { const q = await open(org, `/organizer/line-queue/${id}`); await q.getByRole('button', { name: 'Start Line' }).first().click(); await q.waitForTimeout(400); await L.popup(q).getByRole('button', { name: 'Start Line' }).click(); await settle(q, 1200); return q; };
const join = async (page, id) => { await page.locator('section[aria-label="Virtual line"]').getByRole('button', { name: 'Join Line' }).click(); await settle(page, 900); return page.locator('section[aria-label="Virtual line"]').innerText().catch(() => 'no card'); };
const VIEWS = { line1: ['phone', 'light'], line2: ['phone', 'dark'], line3: ['desk', 'light'], line4: ['desk', 'dark'], line5: ['phone', 'light'] };

main(async () => {
  for (const r of ['pro', 'simpleup', 'team', 'new', ...Object.keys(VIEWS), 'line6']) await step('15-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });

  await step('15.1', 'a team member on the line pages', async () => {
    for (const [view, theme] of CONFIGS) for (const [n, u] of [['list', '/organizer/line-queue'], ['sale', `/organizer/line-queue/${LINE}`]]) {
      const tag = `${view}-${theme}`, c = await context(view, theme, 'team'); const p = await open(c, u); await p.waitForTimeout(700); const t = await text(p);
      check('15.1', `the ${n === 'list' ? 'list of lines' : "sale's line page"} says plainly why it is not theirs (${tag})`, /You can't run this line/.test(t) && /Only the organizer account that owns the sale can open the line and call people\./.test(t) && /You are on the Olive Pro Workspace team, but no team role includes the line yet/.test(t) && !/Forbidden|403|Start Line/.test(t), flat(t.slice(-700)).slice(0, 500)); await shoot(p, `team-line-${n}-${tag}`, { full: false }); await readable(p, '15.1', `it is readable (${n}, ${tag})`, '#main-content');
      if (n === 'sale' && theme === 'light') { await p.getByRole('link', { name: 'Go to your team' }).click(); await p.waitForURL(/\/workspace\//, { timeout: 15000 }).catch(() => {}); await settle(p, 1200); const w = await text(p); check('15.1', `its button opens the team page (${tag})`, /\/workspace\/qa-olive-pro/.test(p.url()) && !/not found|Something went wrong|don't have access/i.test(w), `${short(p)} ; ${flat(w).slice(60, 300)}`); await pix(p, `team-page-${tag}`); }
      await c.close();
    }
    const c = await context('phone', 'dark', 'new'); const p = await open(c, `/organizer/line-queue/${LINE}`); await p.waitForTimeout(600); const t = await text(p); check('15.1', 'a shopper who is on no team reads the short form', /You can't run this line/.test(t) && !/You are on the/.test(t) && /Go to the home page/.test(t), flat(t).slice(-300)); await pix(p, 'team-line-shopper-phone-dark'); await c.close();
  });

  await step('15.2', 'a deleted sale', async () => {
    const org = await context('desk', 'light', 'pro'); const q = await start(org, LINE); const tabs = {};
    for (const [r, [view, theme]] of Object.entries(VIEWS)) { const c = await context(view, theme, r); const p = await open(c, `/sales/${LINE}`); const s = await join(p, LINE); tabs[r] = { c, p, tag: `${view}-${theme}` }; check('15.2', `${r} is in line`, /You're #\d/.test(s), flat(s)); }
    // line5 leaves again before the sale is deleted: nobody tells them anything.
    await tabs.line5.p.locator('section[aria-label="Virtual line"]').getByRole('button', { name: 'Leave Line' }).click(); await settle(tabs.line5.p, 900);
    const e = await W.edit(org, LINE); await e.getByRole('button', { name: 'Delete Sale' }).click(); await e.waitForTimeout(1200); const ask1 = await L.popup(e).innerText(); await pix(e, 'delete-question-edit-page-desk-light');
    check('15.2', 'the question on the edit page says how many wait', /4 people are waiting in line for this sale/.test(ask1) && /Delete "Maple Street Estate Sale"\? This can't be undone\./.test(ask1), flat(ask1)); await L.popup(e).getByRole('button', { name: /Cancel/ }).click(); await e.close(); await q.close();
    let go; for (const [view, theme] of [['desk', 'light'], ['phone', 'light'], ['desk', 'dark'], ['phone', 'dark']]) { // the last one is used to delete
      const c = await context(view, theme, 'pro'); const p = await open(c, '/organizer/sales'); const card = p.locator('div', { hasText: 'Maple Street Estate Sale' }).filter({ has: p.locator('button[title="Delete this sale"]') }).last(); await card.locator('button[title="Delete this sale"]').first().click(); await p.waitForTimeout(1200); const ask = await L.popup(p).innerText();
      check('15.2', `the question on the sales list says it too (${view} ${theme})`, /4 people are waiting in line for this sale\. If you delete it, their place ends and their page says the sale was called off\./.test(ask) && /Maple Street Estate Sale/.test(ask), flat(ask)); await pix(p, `delete-question-list-${view}-${theme}`);
      if (view === 'phone' && theme === 'dark') { await L.popup(p).getByRole('button', { name: /Confirm|Delete/ }).click(); await settle(p, 2500); check('15.2', 'the sale is deleted and gone from the list', !!(await db.sale.findUnique({ where: { id: LINE } })).deletedAt && !(await text(p)).includes('Maple Street Estate Sale'), short(p)); await pix(p, 'delete-done-list-phone-dark'); }
      await c.close();
    }
    await new Promise((r) => setTimeout(r, 2500)); const n = {}; for (const r of [...Object.keys(VIEWS), 'line6', 'pro']) n[r] = (await notices(r)).length; const first = (await notices('line1'))[0];
    check('15.2', 'each of the four gets one notice, and nobody else', ['line1', 'line2', 'line3', 'line4'].every((r) => n[r] === 1) && !n.line5 && !n.line6 && !n.pro, `${JSON.stringify(n)} ; "${first?.title}" "${first?.body}"`);
    // The page that is still open.
    for (const r of ['line1', 'line2', 'line3', 'line4']) { const { p, tag } = tabs[r]; await p.getByText(/was called off/).first().waitFor({ timeout: 25000 }).catch(() => {}); const t = await text(p); const card = await p.locator('section[aria-label="Virtual line"]').innerText().catch(() => 'no card');
      check('15.2', `the page they have open says it was called off, their place, and Leave (${tag})`, /Maple Street Estate Sale was called off/.test(card) && /You are #\d in its line, but nobody will be called/.test(card) && /Leave Line/.test(card) && !/Sale not found/.test(t), flat(card)); await shoot(p, `called-off-open-page-${tag}`, { full: false }); await readable(p, '15.2', `the card is readable (${tag})`, 'section[aria-label="Virtual line"]');
      await p.reload(); await settle(p, 1500); const c2 = await p.locator('section[aria-label="Virtual line"]').innerText().catch(() => 'no card'); check('15.2', `and still after a reload (${tag})`, /was called off/.test(c2) && /You are #\d/.test(c2) && /Leave Line/.test(c2), `${short(p)} ; ${flat(c2)}`); await shoot(p, `called-off-after-reload-${tag}`, { full: false }); }
    // The notice in the app.
    for (const r of ['line3', 'line2']) { const { c, tag } = tabs[r]; const p = await open(c, '/notifications'); const t = await text(p); check('15.2', `the notice in the app (${tag})`, /The sale you are in line for was called off/.test(t) && /The organizer deleted "Maple Street Estate Sale", so nobody will be called from its line\./.test(t), flat((t.match(/The sale you are in line[\s\S]{0,200}/) || ['not there'])[0])); await shoot(p, `called-off-notice-${tag}`, { full: false });
      await p.getByText('The sale you are in line for was called off').first().click(); await settle(p, 1800); const b = await text(p); check('15.2', `pressing it leads to a page that says the same (${tag})`, /was called off/.test(b) && !/Page not found/.test(b), `${short(p)} ; ${flat(b).slice(0, 300)}`); await pix(p, `called-off-notice-pressed-${tag}`); await p.close(); }
    for (const r of ['line2', 'line3']) { const { p, tag } = tabs[r]; await p.locator('section[aria-label="Virtual line"]').getByRole('button', { name: 'Leave Line' }).click(); await settle(p, 1500); const en = await db.lineEntry.findFirst({ where: { saleId: LINE, userId: `qa-${r}` } }); const t = await text(p); check('15.2', `Leave works from there and the card goes (${tag})`, en.status === 'CANCELLED' && !/Leave Line/.test(t), `${en.status} ; ${short(p)}`); await pix(p, `called-off-left-${tag}`); await p.reload(); await settle(p, 900); check('15.2', `it does not come back (${tag})`, !/was called off/.test(await text(p)), short(p)); }
    const o = await open(org, `/organizer/line-queue/${LINE}`); await o.waitForTimeout(600); const ot = await text(o); const dead = await o.locator('button').evaluateAll((b) => b.filter((x) => x.offsetParent && /^(Start Line|Close Line|Call Next|Notify All|Entered|Skip|Remove)/.test(x.innerText.trim()) && !x.disabled).map((x) => x.innerText.trim())); check('15.2', "the organizer's line page says the sale is deleted and has no dead buttons", /deleted/i.test(ot) && !dead.length, `${dead.join(', ') || 'no buttons'} ; ${flat(ot).slice(100, 500)}`);
    for (const [view, theme] of CONFIGS) { const c = await context(view, theme, 'pro'); const p = await open(c, `/organizer/line-queue/${LINE}`); await p.waitForTimeout(500); await shoot(p, `deleted-sale-line-organizer-${view}-${theme}`, { full: false }); await readable(p, '15.2', `it is readable (${view} ${theme})`, '#main-content'); await c.close(); }
    for (const t of Object.values(tabs)) await t.c.close(); await org.close();
    const m = (await notices('line1')).length + (await notices('line4')).length; check('15.2', 'nobody is told a second time', m === 2, `${m}`);
  });

  await step('15.3', 'a cancelled sale', async () => {
    const org = await context('desk', 'light', 'simpleup'); const q = await start(org, UP); const tabs = {};
    for (const r of ['line4', 'line6']) { const [view, theme] = VIEWS[r] || ['phone', 'dark']; const c = await context(view, theme, r); const p = await open(c, `/sales/${UP}`); check('15.3', `${r} is in line`, /You're #\d/.test(await join(p, UP)), ''); tabs[r] = { c, p, tag: `${view}-${theme}` }; }
    const r1 = await call(q, 'POST', `/sales/${UP}/cancel`, { cancellationReason: 'WEATHER' }), r2 = await call(q, 'POST', `/sales/${UP}/cancel`, { cancellationReason: 'WEATHER' }); await new Promise((r) => setTimeout(r, 2500));
    const a = (await notices('line4')).filter((x) => x.link.includes(UP)), b = await notices('line6'); check('15.3', 'both are told once that it was cancelled, also when it is cancelled twice', r1.status === 200 && a.length === 1 && b.length === 1 && /The organizer cancelled "Harbor Road Tag Sale", so nobody will be called from its line\./.test(b[0].body), `${r1.status} then ${r2.status} ; ${a.length} and ${b.length} ; ${b[0]?.body}`);
    for (const { p, tag } of Object.values(tabs)) { await p.waitForTimeout(16000); const t1 = await text(p); await pix(p, `cancelled-open-page-${tag}`); await p.reload(); await settle(p, 1500); const t2 = await text(p); await pix(p, `cancelled-after-reload-${tag}`); check('15.3', `their page does not go on as if somebody will be called (${tag})`, !/You're #\d in line/.test(t2) && /cancel|called off|no longer|ended/i.test(t2), `open: ${flat((t1.match(/[^\n]*(in line|called off|cancel)[^\n]*/gi) || ['nothing']).slice(0, 3).join(' / '))} ; reloaded: ${short(p)} ${flat(t2).slice(60, 330)}`); }
    await q.reload(); await settle(q, 1200); await shoot(q, 'cancelled-line-organizer-desk-light', { full: false }); check('15.3', "the organizer's line page of a cancelled sale (recorded)", null, flat(await text(q)).slice(80, 600));
    for (const t of Object.values(tabs)) await t.c.close(); await org.close();
  });

  await step('15.4', 'a sale with one person in line, and with none', async () => {
    const TWO = 'cqalinedays00000000000000'; await db.sale.create({ data: { id: 'cqalineone000000000000000', organizerId: 'qa-org-pro', title: 'Mill Pond Sale', description: 'Tools.', startDate: new Date(Date.now() + 0.4 * H), endDate: new Date(Date.now() + 7 * H), address: '100 Sample St', city: 'Grand Rapids', state: 'MI', zip: '49503', lat: 42.9634, lng: -85.6681, status: 'PUBLISHED', publishedAt: new Date(), photoUrls: ['https://res.cloudinary.com/demo/qa-sale.jpg'] } });
    const org = await context('phone', 'light', 'pro'); const q = await start(org, 'cqalineone000000000000000'); const c = await context('phone', 'light', 'line5'); const p = await open(c, '/sales/cqalineone000000000000000'); await join(p, ''); const e = await W.edit(org, 'cqalineone000000000000000', q); await e.getByRole('button', { name: 'Delete Sale' }).click(); await e.waitForTimeout(1200); const ask = await L.popup(e).innerText(); check('15.4', 'one person: "1 person is waiting"', /1 person is waiting in line for this sale/.test(ask), flat(ask)); await pix(e, 'delete-question-one-person-phone-light'); await L.popup(e).getByRole('button', { name: /Cancel/ }).click();
    const f = await W.edit(org, 'cqamain000000000000000000', e); await f.getByRole('button', { name: 'Delete Sale' }).click(); await f.waitForTimeout(1200); const ask0 = await L.popup(f).innerText(); check('15.4', 'nobody in line: only the plain question', !/waiting in line/.test(ask0) && /Delete "Willow Farm Estate Sale"/.test(ask0), flat(ask0)); await c.close(); await org.close();
  });
});
