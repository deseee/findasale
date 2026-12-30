// Every Hunt Pass screen for every kind of member, the cancel flow and the server's refusals.
const L = require('../lib.cjs');
const { db, H, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call, backendLog } = L;
const PAGES = ['/shopper/hunt-pass', '/profile', '/shopper/dashboard', '/shopper/ranks', '/coupons', '/shopper/league', '/leaderboard', '/shopper/rare-finds', '/shopper/loot-legend', '/shopper/loyalty'];
const SELL = /Upgrade to Hunt Pass|Subscribe Now|Subscribe to Hunt Pass|Get Hunt Pass|Activate free trial|Try Hunt Pass|Unlock with Hunt Pass|Start (your )?(free )?trial/i;
const INCLUDED = ['gm', 'gmspent', 'gmpay', 'gmtrial'];
const HOLDS = [...INCLUDED, 'payer'];
const slug = (p) => p.replace(/^\//, '').replace(/\//g, '-');

main(async () => {
  for (const r of ['new', 'ranger', 'sage', 'payer', 'gm', 'gmspent', 'gmpay', 'gmtrial', 'gmfraud', 'admin']) await step('3-setup', `sign in ${r}`, async () => {
    const { ctx, page } = await signIn(r);
    // Straight after signing in, before any reload: the page must already know about the included pass.
    if (r === 'gm') { await open(ctx, '/', { page }); await page.evaluate(() => window.next.router.push('/shopper/hunt-pass')); await settle(page, 1200); check('3.0', 'Grandmaster right after signing in sees the included pass', /Included with Grandmaster/.test(await text(page))); }
    await ctx.close();
  });

  for (const role of ['new', 'ranger', 'sage', 'payer', 'gm', 'gmspent', 'gmpay', 'gmtrial', 'gmfraud']) {
    const ctx = await context('desk', 'light', role);
    const page = await open(ctx, '/shopper/hunt-pass');
    for (const p of PAGES) await step('3.1', `${role} ${p}`, async () => {
      await open(ctx, p, { page });
      const b = await text(page);
      const sells = await page.locator('main a, main button, a, button').evaluateAll((els, re) => els.filter((e) => e.offsetParent && new RegExp(re, 'i').test(e.innerText)).map((e) => e.innerText.trim()), SELL.source);
      const lines = (b.match(/[^\n]*Hunt Pass[^\n]*/g) || []).slice(0, 8).join(' / ');
      const keep = ['/shopper/hunt-pass', '/shopper/dashboard', '/coupons', '/profile'].includes(p) || role === 'gm';
      const shot = keep ? await shoot(page, `hp-${slug(p)}-${role}-desk-light`) : '';
      if (INCLUDED.includes(role)) check('3.1', `${role} ${p}: no subscribe or trial offer`, sells.length === 0, `offers=${sells.join(' | ') || 'none'} ; ${lines}`, shot);
      else if (role === 'payer') check('3.1', `${role} ${p}: no subscribe or trial offer`, sells.length === 0, `offers=${sells.join(' | ') || 'none'} ; ${lines}`, shot);
      else check('3.1', `${role} ${p}: what is offered`, null, `offers=${sells.join(' | ') || 'none'} ; ${lines}`, shot);
    });
    await step('3.2', `account menu ${role}`, async () => {
      await open(ctx, '/', { page });
      const b = page.locator('button[aria-label^="User menu"]:visible').first();
      await b.click(); await page.waitForTimeout(500);
      const menu = await text(page);
      const active = /Hunt Pass Active/.test(menu);
      check('3.2', `account menu ${role}: Hunt Pass Active ${HOLDS.includes(role) ? 'shown' : 'not shown'}`, active === HOLDS.includes(role), '', ['gm', 'payer', 'gmfraud'].includes(role) ? await shoot(page, `hp-menu-${role}-desk-light`, { full: false }) : '');
    });
    await ctx.close();
  }

  await step('3.3', 'what each role should read on the Hunt Pass page', async () => {
    const want = {
      gm: /Included with Grandmaster[\s\S]*It lasts as long as your rank, and spending XP or a new year never takes a rank away/, gmspent: /Included with Grandmaster/, gmpay: /Included with Grandmaster[\s\S]*You also have a paid Hunt Pass[\s\S]*still renews[\s\S]*Renews on [A-Z][a-z]+ \d+, \d{4} for \$4\.99[\s\S]*Cancel Hunt Pass/,
      gmtrial: /Included with Grandmaster[\s\S]*no recurring billing, so there is nothing to cancel/, payer: /Hunt Pass Active[\s\S]*Renews on [\s\S]*Cancel Hunt Pass/, new: /\$4\.99[\s\S]*Upgrade to Hunt Pass/, gmfraud: /Upgrade to Hunt Pass/,
    };
    for (const [role, re] of Object.entries(want)) for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, role);
      const page = await open(ctx, '/shopper/hunt-pass');
      const b = await text(page);
      check('3.3', `Hunt Pass page ${role} ${view} ${theme}`, re.test(b) && !(INCLUDED.includes(role) && /Upgrade to Hunt Pass/.test(b)), b.split('\n').filter((x) => /Hunt Pass|renew|Included|cancel/i.test(x)).slice(0, 9).join(' / '), await shoot(page, `hunt-pass-${role}-${view}-${theme}`));
      await ctx.close();
    }
  });

  await step('3.4', 'subscribe modal of a new shopper', async () => {
    for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, 'new');
      const page = await open(ctx, '/shopper/hunt-pass');
      await page.getByRole('button', { name: 'Upgrade to Hunt Pass' }).first().click(); await page.waitForTimeout(500);
      const m = await L.popup(page).innerText();
      check('3.4', `modal opens with price and terms ${view} ${theme}`, /\$4\.99\/month/.test(m) && /Terms of Service/.test(m), m.slice(0, 300), await shoot(page, `hunt-pass-modal-${view}-${theme}`, { full: false }));
      await ctx.close();
    }
  });

  await step('3.5', 'other widths and themes of the shared pages', async () => {
    for (const role of ['gm', 'gmpay', 'new']) for (const [view, theme] of CONFIGS.slice(1)) {
      const ctx = await context(view, theme, role);
      const page = await open(ctx, '/shopper/dashboard');
      await shoot(page, `hp-shopper-dashboard-${role}-${view}-${theme}`);
      if (role === 'gm') for (const p of ['/shopper/ranks', '/coupons', '/shopper/league', '/leaderboard', '/shopper/rare-finds', '/profile', '/shopper/loot-legend']) await step('3.5', `${p} ${view} ${theme}`, async () => { await open(ctx, p, { page }); await shoot(page, `hp-${slug(p)}-${role}-${view}-${theme}`); });
      await ctx.close();
    }
  });

  await step('3.6', 'league and leaderboard badges', async () => {
    const ctx = await context('desk', 'light', 'new');
    const page = await open(ctx, '/leaderboard');
    const r = await page.evaluate(async () => { const a = await (await fetch('/api/leaderboard/shoppers')).json(); return a; });
    const rows = Array.isArray(r) ? r : r.shoppers || r.leaderboard || r.data || [];
    check('3.6', 'leaderboard answer: who has the pass', null, JSON.stringify(rows.map((x) => [x.name || x.displayName, x.explorerRank, x.huntPassActive, x.hasHuntPass, x.guildXp])).slice(0, 850));
    await ctx.close();
  });

  await step('3.7', 'server refuses to sell to a Grandmaster', async () => {
    for (const role of ['gm', 'gmspent', 'gmtrial', 'gmpay']) {
      const ctx = await context('desk', 'light', role);
      const page = await open(ctx, '/shopper/hunt-pass');
      const before = backendLog().length;
      const u0 = await db.user.findUnique({ where: { id: `qa-${role}` } });
      const s = await call(page, 'POST', '/streaks/subscribe-huntpass', { sourceId: 'cnon:card-nonce-ok' });
      const t = await call(page, 'POST', '/users/hunt-pass/trial');
      const re = role === 'gmpay' ? null : await call(page, 'POST', '/streaks/resume-huntpass');
      const u1 = await db.user.findUnique({ where: { id: `qa-${role}` } });
      const same = ['huntPassActive', 'huntPassBillingProcessor', 'huntPassSquareCardId'].every((k) => u0[k] === u1[k]) && String(u0.huntPassExpiry) === String(u1.huntPassExpiry);
      const log = backendLog().slice(before);
      const charges = await db.organizerBillingCharge.count({ where: { organizerId: `qa-${role}` } });
      check('3.7', `${role}: subscribe answers HUNT_PASS_INCLUDED, nothing charged or changed`, s.status === 409 && s.data.code === 'HUNT_PASS_INCLUDED' && same && !charges && !/tokenize|charge|squareup|Square/i.test(log), `${JSON.stringify(s)} | log: ${(log.match(/.*(tokenize|charge|square).*/i) || ['clean'])[0].slice(0, 200)}`);
      check('3.7', `${role}: trial answers HUNT_PASS_INCLUDED`, t.status === 409 && t.data.code === 'HUNT_PASS_INCLUDED', JSON.stringify(t));
      if (re) check('3.7', `${role}: resume`, null, JSON.stringify(re));
      await ctx.close();
    }
    // The same request from someone who may buy does reach the card step (and fails there: no Square key in the test copy).
    const ctx = await context('desk', 'light', 'ranger');
    const page = await open(ctx, '/shopper/hunt-pass');
    const before = backendLog().length;
    const s = await call(page, 'POST', '/streaks/subscribe-huntpass', { sourceId: 'cnon:card-nonce-ok' });
    await page.waitForTimeout(500);
    check('3.7', 'control: a Ranger reaches the card step', s.status === 400 && /tokenize/i.test(backendLog().slice(before)), JSON.stringify(s));
    check('3.7', 'control: a failed sign-up leaves no pass behind', (await db.user.findUnique({ where: { id: 'qa-ranger' } })).huntPassActive === false);
    await ctx.close();
  });

  await step('3.8', 'cancel: a paying Grandmaster', async () => {
    const ctx = await context('phone', 'dark', 'gmpay');
    const page = await open(ctx, '/shopper/hunt-pass');
    await page.getByRole('button', { name: 'Cancel Hunt Pass' }).first().click(); await page.waitForTimeout(500);
    const d = await L.popup(page).innerText();
    check('3.8', 'the question says the perks stay', /Cancel your Hunt Pass\?/.test(d) && /You keep every Hunt Pass perk at no cost with your Grandmaster rank/.test(d), d, await shoot(page, 'cancel-dialog-gmpay-phone-dark', { full: false }));
    await L.popup(page).getByRole('button', { name: 'Cancel Hunt Pass' }).click(); await settle(page, 1200);
    let b = await text(page);
    check('3.8', 'after canceling: no more charges, perks stay, nothing to resume', /Your paid subscription is canceled/.test(b) && /Included with Grandmaster/.test(b) && !/Keep my Hunt Pass/.test(b) && !/You also have a paid Hunt Pass/.test(b), b.split('\n').filter((x) => /cancel|charged|paid/i.test(x)).join(' / '), await shoot(page, 'canceled-gmpay-phone-dark'));
    await page.reload(); await settle(page, 1000); b = await text(page);
    const u = await db.user.findUnique({ where: { id: 'qa-gmpay' } });
    check('3.8', 'persisted after reload', /Your paid subscription is canceled/.test(b) && u.huntPassCancelAtPeriodEnd === true && u.huntPassActive === true, JSON.stringify([u.huntPassCancelAtPeriodEnd, u.huntPassActive]));
    const re = await call(page, 'POST', '/streaks/resume-huntpass');
    check('3.8', 'resume is refused as included', re.status === 409 && re.data.code === 'HUNT_PASS_INCLUDED', JSON.stringify(re));
    await ctx.close();
    const n = await db.notification.findMany({ where: { userId: 'qa-gmpay' } });
    check('3.8', 'confirmation notice wording', n.some((x) => /will not renew/.test(x.body) && /Grandmaster/.test(x.body)), n.map((x) => `${x.title}: ${x.body}`).join('\n'));
  });
  await step('3.9', 'cancel and undo: an ordinary paying member', async () => {
    const ctx = await context('desk', 'light', 'payer');
    const page = await open(ctx, '/shopper/hunt-pass');
    await page.getByRole('button', { name: 'Cancel Hunt Pass' }).first().click(); await page.waitForTimeout(500);
    const d = await L.popup(page).innerText();
    check('3.9', 'the question gives the end date', /You keep every Hunt Pass perk until [A-Z][a-z]+ \d+, \d{4}/.test(d), d, await shoot(page, 'cancel-dialog-payer-desk-light', { full: false }));
    await L.popup(page).getByRole('button', { name: 'Cancel Hunt Pass' }).click(); await settle(page, 1200);
    check('3.9', 'canceled with end date and undo', /Your Hunt Pass is canceled/.test(await text(page)) && /Keep my Hunt Pass/.test(await text(page)), '', await shoot(page, 'canceled-payer-desk-light'));
    await page.getByRole('button', { name: 'Keep my Hunt Pass' }).click(); await settle(page, 1200);
    await page.reload(); await settle(page, 800);
    check('3.9', 'undo turns the renewal back on', /Renews on/.test(await text(page)) && (await db.user.findUnique({ where: { id: 'qa-payer' } })).huntPassCancelAtPeriodEnd === false);
    await ctx.close();
  });
  await step('3.10', 'free trial from Loot Legend', async () => {
    const ctx = await context('phone', 'light', 'new');
    const page = await open(ctx, '/shopper/loot-legend');
    const b = page.getByRole('button', { name: /Activate free trial/ });
    if (await b.count()) { await b.first().click(); await settle(page, 1500); }
    const u = await db.user.findUnique({ where: { id: 'qa-new' } });
    check('3.10', 'the trial button starts a trial', u.huntPassActive === true, `${u.huntPassActive} ${u.huntPassExpiry} | ${(await text(page)).slice(0, 300)}`, await shoot(page, 'loot-legend-trial-phone-light', { full: false }));
    const b1 = await text(page);
    check('3.10', 'the page changes at once: no trial or upgrade offer left', !/Try Hunt Pass FREE|Upgrade to Hunt Pass/.test(b1), b1.slice(0, 400));
    await page.reload(); await settle(page, 1200);
    check('3.10', 'and after a reload', !/Try Hunt Pass FREE|Upgrade to Hunt Pass/.test(await text(page)));
    await open(ctx, '/shopper/hunt-pass', { page }); const hp = await text(page);
    check('3.10', 'Hunt Pass page on a trial: active, no renewal, says when it ends', /Hunt Pass Active/.test(hp) && /no recurring billing, so there is nothing to cancel\. It ends on [A-Z][a-z]+ \d+, \d{4}/.test(hp) && !/Renews/.test(hp), hp.split('\n').filter((x) => /Pass|ends|bill/i.test(x)).slice(0, 5).join(' / '), await shoot(page, 'hunt-pass-trial-phone-light', { full: false }));
    const again = await call(page, 'POST', '/users/hunt-pass/trial'); check('3.10', 'a second trial is refused', again.status === 409, JSON.stringify(again));
    await ctx.close();
  });
  await step('3.11', 'reaching Grandmaster while a sign-up window is open', async () => {
    const ctx = await context('desk', 'dark', 'sage');
    const page = await open(ctx, '/shopper/hunt-pass');
    await db.user.update({ where: { id: 'qa-sage' }, data: { guildXp: 12005, explorerRank: 'GRANDMASTER' } });
    const s = await call(page, 'POST', '/streaks/subscribe-huntpass', { sourceId: 'cnon:card-nonce-ok' });
    check('3.11', 'refused as included with the page still showing the price', s.status === 409 && s.data.code === 'HUNT_PASS_INCLUDED', JSON.stringify(s));
    await page.reload(); await settle(page, 1000);
    check('3.11', 'after reload the page says included', /Included with Grandmaster/.test(await text(page)));
    await ctx.close();
  });
  await step('3.12', 'admin', async () => { const ctx = await context('desk', 'light', 'admin'); const page = await open(ctx, '/shopper/hunt-pass'); await shoot(page, 'hunt-pass-admin-desk-light'); check('3.12', 'admin can open the Hunt Pass page', /Hunt Pass/.test(await text(page))); await ctx.close(); });
});
