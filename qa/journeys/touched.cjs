// PR 135: pages it only changed a line of. They load, throw nothing and do not scroll sideways, and the new line is there.
const L = require('../lib.cjs');
const { db, H, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, overflow, health, expected } = L;
L.VIEWS.desk.width = 1440;
expected.push(/^500 GET \/api\/geocode\?/, /^50\d POST \/api\/square-connect\/consignor\/[^/]+\/onboard/);
const id = (k) => `cqa${k}`.padEnd(25, '0');
main(async () => {
  for (const r of ['seller1', 'buyer1', 'simple', 'owner']) await (await signIn(r)).ctx.close();
  await db.sale.update({ where: { id: id('rtshop1') }, data: { returnWindowHours: 24 } });
  await db.sale.update({ where: { id: id('rtshop2') }, data: { returnWindowHours: null } });
  await db.sale.update({ where: { id: id('rtopen1') }, data: { returnWindowHours: 48 } });
  const pages = [
    ['return-policy', '/return-policy', null, null, /until 48 hours after the sale ends\. If you paid after the sale ended.*30 days from your payment.*up to 3 times for the same purchase/s, /return request until 48 hours/],
    ['faq', '/faq', null, async (p) => { await p.getByRole('button', { name: /What is the return and refund policy/ }).click(); }, /until 48 hours after the sale ends, or 48 hours after you pay if the sale had already ended\. From a storefront that is\s+always open you have 30 days from your payment/, /generally sold as-is/],
    ['faq-organizer', '/faq', null, async (p) => { await p.getByRole('button', { name: 'For Organizers' }).click(); await p.getByRole('button', { name: /Do you offer refunds to shoppers/ }).click(); }, /30 days after they buy from an always-open storefront.*within 30 days of purchase, or within 30 days of approving a return request/s, /Shoppers can ask to return/],
    ['support', '/support', 'seller1', async (p) => { await p.getByText('How do return requests work?').click(); }, /they have 30 days from the payment\. They can ask up to 3 times.*Refund button on your Payouts page, within 30 days of approving\./s, /A shopper can choose Request Return/],
    ['settings', '/organizer/settings', 'seller1', null, /Settings/],
    ['settings-profile', '/organizer/settings?tab=profile', 'seller1', null, /until 48 hours after your sale ends \(or after they pay, if that is later\), or 30 days after they buy/, /Shoppers can send a return request/],
    ['sale', `/sales/${id('rtopen1')}`, null, null, /Return requests are open for 48 hours after the sale ends\. The organizer decides each one\./, /Holds last/],
    ['sale-signed-in', `/sales/${id('rtopen1')}`, 'buyer1', null, /Lilac Lane Estate Sale 1/],
    ['shop', `/sales/${id('rtshop1')}`, null, null, /Return requests are open for 24 hours after you buy\. The organizer decides each one\./, /Holds last/],
    ['shop-30-days', `/sales/${id('rtshop2')}`, null, null, /Return requests are open for 30 days after you buy\. The organizer decides each one\./, /Holds last/],
    ['unclaimed', `/sales/${id('rtgone1')}`, null, null, /Holds last/, /Holds last/],
    ['card-scan', `/organizer/card-scan/${id('rtopen1')}`, 'seller1', null, /card/i],
    ['stripe-connect', '/organizer/stripe-connect', 'seller1', null, /Square|consignor/i],
    ['stripe-connect-list', '/organizer/stripe-connect', 'owner', null, /Paul Payout 1/],
    ['stripe-connect-simple', '/organizer/stripe-connect', 'simple', null, /TEAMS/],
    ['orders', '/organizer/orders', 'simple', null, /No return requests\./],
    ['history', '/shopper/history', 'buyer1', null, /Oak Rocking Chair 1/],
  ];
  for (const [view, theme] of CONFIGS) for (const [name, url, role, act, want, box] of pages) {
    await step('T', `${name} ${view}-${theme}`, async () => {
      const ctx = await context(view, theme, role), from = health.length, p = await open(ctx, url);
      await settle(p, 900); if (act) { await act(p); await p.waitForTimeout(500); }
      await p.waitForFunction((re) => new RegExp(re.source, re.flags).test(document.body.innerText), { source: want.source, flags: want.flags }, { timeout: 12000 }).catch(() => {});
      const t = await text(p), wide = await overflow(p), bad = health.slice(from).filter((h) => ['console', 'pageerror', '5xx'].includes(h.kind));
      check('T', `${name}: opens, the text is there, no error, no sideways scroll ${view}-${theme}`, want.test(t) && !bad.length && !wide && !/Something went wrong|Application error/.test(t), `text ${want.test(t)} ; ${wide || 'fits'} ; ${bad.map((b) => `${b.kind} ${b.text}`).join(' | ') || 'no errors'}`);
      const at = p.getByText(/Request Return|return request|Return requests are open/i).filter({ visible: true }).first();
      await shoot(p, `T-${name}-${view}-${theme}`, { full: false, at: (await at.count()) ? at : '' });
      if (box) {
        // The block that holds this text, with everything in it.
        const n = await p.evaluate((re) => { const hits = [...document.querySelectorAll('main *')].filter((e) => new RegExp(re).test(e.innerText || '') && ![...e.children].some((c) => new RegExp(re).test(c.innerText || '')) && e.offsetParent); hits.forEach((e) => e.setAttribute('data-qa-box', '')); return hits.length; }, box.source);
        await L.readable(p, 'T3', `${name}: ${n} block(s) about returns or holds can be read ${view}-${theme}`, '[data-qa-box]', /^(sale|shop)/.test(name) && name !== 'sale-signed-in' ? [/^Holds & shipping/, /^Holds last/, /^Return requests are open/] : name === 'settings-profile' ? [/^Shoppers can send/, /^Orders page/] : []);
        await L.pix(p, `T3-${name}-${view}-${theme}`, '[data-qa-box]:visible');
      }
      if (name === 'unclaimed') check('T', `a seller without an account: nothing about return requests ${view}-${theme}`, !/Return requests are open/.test(t));
      if (/^(return-policy|faq)/.test(name)) await L.readable(p, 'T4n', `${name}: the rest of the page ${view}-${theme}`, 'main');
      const faint = (await L.contrast(p, 'main')).filter((c) => !c.off && c.ratio < c.need - 0.05 && /return/i.test(c.s));
      if (faint.length) check('Tn', `${name}: faint text about returns ${view}-${theme}`, null, faint.map((c) => `${c.ratio} "${c.s}"`).join(' | '));
      await ctx.close();
    });
  }
  // Pop-ups of all three kinds, by the reminder button of the calendar.
  for (const [view, theme] of CONFIGS) await step('M', `pop-ups ${view}-${theme}`, async () => {
    const see = async (p, want, kind) => {
      const e = p.locator('div.fixed.right-4 > div').filter({ hasText: want }).last(); await e.waitFor({ timeout: 8000 }); await e.evaluate((x) => { document.querySelectorAll('[data-qa-toast]').forEach((y) => y.removeAttribute('data-qa-toast')); x.setAttribute('data-qa-toast', ''); });
      const c = await L.contrast(p, '[data-qa-toast]'), w = c.find((x) => want.test(x.s)), x = c.find((y) => y.s === '×');
      check('M', `${kind} pop-up at least 4.5:1 ${view}-${theme}`, w?.ratio >= 4.5 && x?.ratio >= 3, `"${w?.s}" ${w?.ratio}:1 ; × ${x?.ratio}:1`); await L.pix(p, `M-toast-${kind}-${view}-${theme}`);
    };
    const go = (p) => p.getByRole('button', { name: 'Remind Me by Email' }).filter({ visible: true }).first();
    const anon = await context(view, theme), a = await open(anon, '/calendar'); await go(a).waitFor({ timeout: 20000 }); await go(a).click(); await see(a, /Sign in to set reminders/, 'info'); await anon.close();
    const ctx = await context(view, theme, 'buyer1'), p = await open(ctx, '/calendar'); await go(p).waitFor({ timeout: 20000 }); await settle(p);
    await p.route('**/api/reminders', (r) => (r.request().method() === 'POST' ? r.abort() : r.continue())); await go(p).click(); await see(p, /Failed to set reminder/, 'error'); await p.unroute('**/api/reminders');
    await settle(p); await go(p).click(); await see(p, /Reminder set for/, 'success'); await ctx.close();
  });
  // The calls of these two pages go through the changed sender: one press with the cookie, one with the cookie gone.
  const lose = (p) => p.evaluate(() => document.addEventListener('click', () => { document.cookie = 'csrf-token=; Max-Age=0; path=/'; }, { capture: true, once: true }));
  const calls = (p, re) => { const got = []; p.on('response', async (r) => { const q = r.request(); if (q.method() === 'POST' && re.test(r.url())) got.push(`${r.status()}${q.headers()['x-csrf-token'] ? ' with token' : ' without'} ${q.headers()['content-type'] || ''} ${(await r.text().catch(() => '')).slice(0, 90)}`); }); return got; };
  await step('T2', 'card scan starts a scan', async () => {
    for (const [i, [view, theme]] of [CONFIGS[0], CONFIGS[3]].entries()) {
      const ctx = await context(view, theme, 'seller1'), p = await open(ctx, `/organizer/card-scan/${id('rtopen1')}`), got = calls(p, /card-scan\/sessions$/);
      const go = p.getByRole('button', { name: 'Start scanning' }); await go.waitFor(); await settle(p); if (i) await lose(p);
      await go.click(); await settle(p, 1500);
      check('T2', `Start scanning gets past the CSRF check, ${i ? 'cookie gone' : 'with its cookie'} ${view}-${theme}`, i ? got.length === 2 && /^403 without/.test(got[0]) && /^20\d with token application\/json/.test(got[1]) : got.length === 1 && /^20\d with token application\/json/.test(got[0]), got.join(' || ') + ' ; rows ' + (await db.cardScanSession.count().catch((e) => 'n/a')));
      await shoot(p, `T2-card-scan-started-${view}-${theme}`, { full: false }); await ctx.close();
    }
  });
  await step('T2', 'consignor payouts invites to Square', async () => {
    for (const i of [0, 1]) {
      const ctx = await context(i ? 'phone' : 'desk', i ? 'dark' : 'light', 'owner'), p = await open(ctx, '/organizer/stripe-connect'), got = calls(p, /\/onboard$/);
      const go = p.getByRole('button', { name: 'Set Up Payouts (Square)' }).first(); await go.waitFor(); await settle(p); if (i) await lose(p);
      await go.click(); await settle(p, 1200);
      check('T2', `Set Up Payouts gets past the CSRF check (no Square app here, so it ends there), ${i ? 'cookie gone' : 'with its cookie'}`, got.length === 1 + i && / with token/.test(got[i]) && !/CSRF/.test(got[i]), got.join(' || '));
      await ctx.close();
    }
  });
});
