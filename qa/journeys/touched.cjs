// PR 135: pages it only changed a line of. They load, throw nothing and do not scroll sideways, and the new line is there.
const L = require('../lib.cjs');
const { db, H, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, overflow, health, expected } = L;
L.VIEWS.desk.width = 1440;
expected.push(/^500 GET \/api\/geocode\?/, /^50\d POST \/api\/square-connect\/consignor\/[^/]+\/onboard/);
const id = (k) => `cqa${k}`.padEnd(25, '0');
main(async () => {
  for (const r of ['seller1', 'buyer1', 'simple', 'owner']) await (await signIn(r)).ctx.close();
  await db.sale.update({ where: { id: id('rtshop1') }, data: { returnWindowHours: 24 } });
  await db.sale.update({ where: { id: id('rtopen1') }, data: { returnWindowHours: 48 } });
  const pages = [
    ['return-policy', '/return-policy', null, null, /choose Request Return\. Your request goes to the seller.*until 48 hours after the sale ends.*Effective|Request Return/s],
    ['faq', '/faq', null, async (p) => { await p.getByRole('button').filter({ hasText: /return|refund|damaged/i }).first().click(); }, /until 48 hours after the sale ends, or 48 hours after you buy if the sale had already ended or is a storefront that is\s+always open/],
    ['support', '/support', 'seller1', null, /How do return requests work\?/],
    ['settings', '/organizer/settings', 'seller1', null, /Settings/],
    ['settings-profile', '/organizer/settings?tab=profile', 'seller1', null, /Shoppers can send a return request until 48 hours after your sale ends/],
    ['sale', `/sales/${id('rtopen1')}`, null, null, /Return requests are open for 48 hours after the sale ends\. The organizer decides each one\./],
    ['sale-signed-in', `/sales/${id('rtopen1')}`, 'buyer1', null, /Lilac Lane Estate Sale 1/],
    ['shop', `/sales/${id('rtshop1')}`, null, null, /Return requests are open for 24 hours after you buy\. The organizer decides each one\./],
    ['card-scan', `/organizer/card-scan/${id('rtopen1')}`, 'seller1', null, /card/i],
    ['stripe-connect', '/organizer/stripe-connect', 'seller1', null, /Square|consignor/i],
    ['stripe-connect-list', '/organizer/stripe-connect', 'owner', null, /Paul Payout 1/],
    ['stripe-connect-simple', '/organizer/stripe-connect', 'simple', null, /TEAMS/],
    ['orders', '/organizer/orders', 'simple', null, /No return requests\./],
    ['history', '/shopper/history', 'buyer1', null, /Oak Rocking Chair 1/],
  ];
  for (const [view, theme] of CONFIGS) for (const [name, url, role, act, want] of pages) {
    await step('T', `${name} ${view}-${theme}`, async () => {
      const ctx = await context(view, theme, role), from = health.length, p = await open(ctx, url);
      await settle(p, 900); if (act) { await act(p); await p.waitForTimeout(500); }
      await p.waitForFunction((re) => new RegExp(re.source, re.flags).test(document.body.innerText), { source: want.source, flags: want.flags }, { timeout: 12000 }).catch(() => {});
      const t = await text(p), wide = await overflow(p), bad = health.slice(from).filter((h) => ['console', 'pageerror', '5xx'].includes(h.kind));
      check('T', `${name}: opens, the text is there, no error, no sideways scroll ${view}-${theme}`, want.test(t) && !bad.length && !wide && !/Something went wrong|Application error/.test(t), `text ${want.test(t)} ; ${wide || 'fits'} ; ${bad.map((b) => `${b.kind} ${b.text}`).join(' | ') || 'no errors'}`);
      const at = p.getByText(/Request Return|return request|Return requests are open/i).filter({ visible: true }).first();
      await shoot(p, `T-${name}-${view}-${theme}`, { full: false, at: (await at.count()) ? at : '' });
      const faint = (await L.contrast(p, 'main')).filter((c) => !c.off && c.ratio < c.need - 0.05 && /return/i.test(c.s));
      if (faint.length) check('Tn', `${name}: faint text about returns ${view}-${theme}`, null, faint.map((c) => `${c.ratio} "${c.s}"`).join(' | '));
      await ctx.close();
    });
  }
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
