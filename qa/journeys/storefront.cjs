// C. Storefronts and the plan they need.
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
const { db, context, open, settle, shoot, check, step, main, text, signIn } = L;
const sid = (id) => `cqa${id}`.padEnd(25, '0');
const status = (page) => page.locator('h1', { hasText: 'Edit Sale' }).innerText();
const badge = (p, word) => p.getByText(word, { exact: true }).first().isVisible();
main(async () => {
  for (const r of ['simple', 'teams', 'oldshop', 'proshop']) await step('C0', `sign in ${r}`, async () => { const { ctx } = await signIn(r); check('C0', `sign in ${r}`, true); await ctx.close(); });
  const looks = [['desk', 'light'], ['phone', 'dark'], ['phone', 'light'], ['desk', 'dark']];

  for (const [view, theme] of looks) await step('C1', `free plan ${view} ${theme}`, async () => {
    const tag = `${view}-${theme}`, id = sid('simplesale'), before = await W.stored(id);
    const ctx = await context(view, theme, 'simple'), e = await ctx.newPage(); await W.listen(e); await W.edit(ctx, id, e);
    await e.locator('#edit-saleType').selectOption({ value: 'RETAIL:storefront' }); await e.waitForTimeout(300);
    await e.locator('#edit-title').fill('Cedar Court Shop');
    await e.getByRole('button', { name: 'Save Changes' }).first().click(); await e.waitForTimeout(2500);
    const notice = await e.locator('form [role="alert"]').innerText().catch(() => 'none');
    check('C1', `free organizer is told a storefront needs TEAMS, nothing changes ${tag}`, /Storefront requires TEAMS/.test(notice) && /Upgrade to TEAMS/.test(notice) && /edit-sale/.test(e.url()) && W.same(before, await W.stored(id)), `${notice.replace(/\n+/g, ' | ')} ; pop-up: ${(await W.said(e)).match(/Storefront requires TEAMS\. [^|]*/)?.[0]} ; ${JSON.stringify(await W.stored(id))}`);
    await shoot(e, `C1-free-plan-notice-${tag}`, { full: false, at: 'form [role="alert"]' });
    if (tag === 'desk-light') {
      check('C1', 'the button goes to the plans', (await e.getByRole('link', { name: 'Upgrade to TEAMS' }).getAttribute('href')) === '/pricing');
      await e.locator('#edit-saleType').selectOption({ value: 'YARD:yard' }); await e.waitForTimeout(300);
      check('C1', 'back to a yard sale: the notice goes and its dates are still in the form', !(await e.locator('form [role="alert"]').count()) && (await e.locator('#edit-startDate').inputValue()) === W.day(12));
    }
    await ctx.close();
  });

  for (const [i, [view, theme]] of looks.slice(0, 2).entries()) await step('C2', `TEAMS plan ${view} ${theme}`, async () => {
    const tag = `${view}-${theme}`, id = sid(`teamssale${i + 1}`);
    const ctx = await context(view, theme, 'teams'), e = await W.edit(ctx, id);
    await e.locator('#edit-saleType').selectOption({ value: 'RETAIL:storefront' }); await e.waitForTimeout(300);
    await shoot(e, `C2-teams-storefront-form-${tag}`, { full: false, at: '#edit-saleType' });
    const ok = await W.save(e), s = await W.stored(id);
    check('C2', `TEAMS organizer turns a sale into a storefront ${tag}`, ok && s.type === 'RETAIL' && s.ongoing === true && s.status === 'PUBLISHED' && s.photos.length === 3, JSON.stringify(s));
    await ctx.close();
    const anon = await context(view, theme), v = await W.visit(anon, id, async (p) => /Permanent Storefront/i.test(await W.when(p)));
    check('C2', `its page says it is a permanent storefront ${tag}`, v.ok && v.status === 200, `after ${v.seconds}s: ${await W.when(v.page)}`); await shoot(v.page, `C2-storefront-page-${tag}`, { full: false }); await anon.close();
  });

  for (const [i, key] of ['oldshop', 'proshop'].entries()) {
    const [view, theme] = looks[i], tag = `${key}-${view}-${theme}`, id = sid(key), plan = key === 'oldshop' ? 'free plan' : 'PRO plan';
    const ctx = await context(view, theme, key), anon = await context(view, theme);
    await step('C3', `storefront already live ${tag}`, async () => {
      const before = await W.stored(id);
      let v = await W.visit(anon, id); const box = await W.when(v.page);
      check('C3', `a live storefront on the ${plan} opens for visitors`, v.status === 200 && /Permanent Storefront/i.test(box) && (await text(v.page)).includes('Corner Shop'), `HTTP ${v.status} ; ${box}`); await shoot(v.page, `C3-old-storefront-page-${tag}`, { full: false }); await v.page.close();
      const e = await W.edit(ctx, id);
      check('C3', `edit-sale shows it as a live storefront (${plan})`, /Live/.test(await status(e)) && (await e.locator('#edit-saleType').inputValue()) === 'RETAIL:storefront', await status(e));
      await e.locator('#edit-title').fill(`${before.title} and Attic`); await e.locator('#edit-description').fill('New hours and new stock every Friday.');
      const ok = await W.save(e), s = await W.stored(id);
      check('C3', `it can be edited and saved and stays live (${plan})`, ok && s.status === 'PUBLISHED' && s.title.endsWith('and Attic') && W.same({ ...s, title: '' }, { ...before, title: '' }), JSON.stringify(s)); await e.close();
      v = await W.visit(anon, id, async (p) => (await text(p)).includes('and Attic'));
      check('C3', `visitors see the new name (${plan})`, v.ok, `after ${v.seconds}s`); await v.page.close();
    });
    const ORDINARY = 'Close this sale early? You can reopen it later from your dashboard.';
    let kept = null;
    const goOn = async (e) => { const seen = []; for (let k = 0; k < 2; k++) { const go = L.popup(e).getByRole('button', { name: /Reopen sale|Publish, then add items|Confirm/ }).first(); if (await go.isVisible().catch(() => false)) { seen.push((await L.popup(e).innerText()).replace(/\n+/g, ' | ')); await go.click(); await e.waitForTimeout(2000); } } return seen; };
    const shutPage = async (where) => { const v = await W.visit(anon, id, async (p) => badge(p, 'Ended')); check('C4', `visitors see that it is closed (${plan}, ${where})`, v.ok, `HTTP ${v.status} after ${v.seconds}s ; ${await W.when(v.page)}`); await L.pix(v.page, `C4-closed-page-${where}-${tag}`); await v.page.close(); };
    const openAgain = async (where) => {
      const s = await W.stored(id);
      check('C4', `it is live again, still a storefront with the same dates and photos (${plan}, ${where})`, W.same(s, { ...kept, status: 'PUBLISHED' }) && s.type === 'RETAIL' && s.ongoing === true, `${JSON.stringify(s)} ; before ${JSON.stringify(kept)}`);
      const v = await W.visit(anon, id, async (p) => /Permanent Storefront/i.test(await W.when(p)) && badge(p, 'Live now'));
      check('C4', `visitors get the open shop again (${plan}, ${where})`, v.ok && v.status === 200, `HTTP ${v.status} after ${v.seconds}s ; ${await W.when(v.page)}`); await shoot(v.page, `C4-open-again-page-${where}-${tag}`, { full: false }); await v.page.close();
      const q = await anon.newPage(); let n = 0; for (let k = 0; k < 6 && !n; k++) { await open(anon, `/search?q=${encodeURIComponent('Corner Shop')}`, { page: q }); await q.waitForTimeout(2500); n = await q.locator(`a[href*="/sales/${id}"]`).count(); }
      check('C4', `search has the open shop again (${plan}, ${where})`, n > 0, `${n} links`); await q.close();
    };
    await step('C4', `closed and reopened in edit-sale ${tag}`, async () => {
      kept = await W.stored(id);
      const e = await ctx.newPage(); await W.listen(e); await W.edit(ctx, id, e);
      await e.getByRole('button', { name: 'Close Early' }).click(); await e.waitForTimeout(500);
      const ask = (await L.popup(e).innerText().catch(() => 'no question')).replace(/\n+/g, ' | '); await shoot(e, `C4-close-question-${tag}`, { full: false, health: false });
      check('C4', `closing asks the ordinary question, nothing about a plan (${plan})`, ask.includes(ORDINARY) && !/TEAMS|upgrad/i.test(ask), ask);
      await L.popup(e).getByRole('button', { name: 'Confirm' }).click(); await e.waitForTimeout(2500);
      const ended = await W.stored(id); check('C4', `it closes (${plan})`, W.same(ended, { ...kept, status: 'ENDED' }), JSON.stringify(ended));
      await shutPage('edit-sale');
      await W.edit(ctx, id, e); await e.getByRole('button', { name: 'Reopen', exact: true }).click(); await e.waitForTimeout(1500); await L.pix(e, `C4-reopen-question-${tag}`);
      const seen = await goOn(e); const notice = (await e.locator('[role="alert"]').allInnerTexts()).join(' / '), saidThen = await W.said(e);
      check('C4', `reopening asks the ordinary question and no plan is mentioned (${plan})`, seen.length > 0 && !/TEAMS|upgrad/i.test(seen.join(' ')) && !/Storefront requires|TEAMS plan|TEAMS-tier/i.test(notice + saidThen) && (key === 'oldshop' ? /Publish without items/ : /Reopen this sale\?/).test(seen[0]), `asked: ${seen.join(' // ') || 'nothing'} ; notice: ${notice || 'none'} ; said: ${(await W.said(e)).split(' || ').filter((x) => /reopen|live|TEAMS plan/i.test(x)).slice(0, 4).join(' / ')}`);
      await e.waitForTimeout(1500); await shoot(e, `C4-reopened-${tag}`, { full: false }); check('C4', `edit-sale says live again (${plan})`, /Live/.test(await status(e)), await status(e));
      await openAgain('edit-sale'); await e.close();
    });
    await step('C5', `closed and reopened on the dashboard ${tag}`, async () => {
      const e = await ctx.newPage(); await W.listen(e); await open(ctx, '/organizer/dashboard', { page: e }); await settle(e, 1500);
      await e.getByRole('button', { name: 'Close Sale', exact: true }).first().click(); await e.waitForTimeout(500);
      const ask = (await L.popup(e).innerText().catch(() => 'no question')).replace(/\n+/g, ' | '); await shoot(e, `C5-dashboard-close-question-${tag}`, { full: false, health: false });
      check('C5', `the dashboard asks the ordinary question (${plan})`, ask.includes(ORDINARY) && !/TEAMS|upgrad/i.test(ask), ask);
      await L.popup(e).getByRole('button', { name: /Confirm|Close/ }).last().click(); await e.waitForURL(/settlement/, { timeout: 15000 }).catch(() => {}); await settle(e, 800);
      check('C5', `it closes from the dashboard (${plan})`, (await W.stored(id)).status === 'ENDED', e.url().replace(L.BASE, ''));
      await open(ctx, '/organizer/dashboard', { page: e }); await settle(e, 1500);
      const again = e.getByRole('button', { name: 'Reopen', exact: true }).first(); await L.pix(e, `C5-dashboard-closed-${tag}`, again); await again.click(); await e.waitForTimeout(1200);
      const seen = await goOn(e); await e.waitForTimeout(1500); const body = await text(e);
      check('C5', `the dashboard reopens it without a word about a plan (${plan})`, seen.length > 0 && !/Storefront requires TEAMS/.test(body + (await W.said(e))), `asked: ${seen.join(' // ')}`); await shoot(e, `C5-dashboard-reopened-${tag}`, { full: false });
      await openAgain('dashboard'); await e.close();
    });
    await step('C6', `no new storefront on the ${plan} ${tag}`, async () => {
      const role = key, all = async () => (await W.mine(role)).map((s) => `${s.id} ${s.saleType} ${s.status}`), before = await all();
      const e = await ctx.newPage(); await W.listen(e); await W.edit(ctx, id, e);
      await e.getByRole('button', { name: 'Duplicate', exact: true }).click(); await e.waitForTimeout(2500);
      const notice = (await e.locator('form [role="alert"]').allInnerTexts()).join(' / ').replace(/\n+/g, ' | ');
      check('C6', `copying the shop is refused with the plan message (${plan})`, /Storefront requires TEAMS/.test(notice) && /Upgrade to TEAMS/.test(notice) && W.same(before, await all()), `${notice} ; ${(await all()).length} sales`); await shoot(e, `C6-copy-refused-${tag}`, { full: false, at: 'form [role="alert"]' });
      // A new one in the wizard: as a draft and published.
      await open(ctx, '/organizer/create-sale', { page: e }); await W.stepOne(e, { type: 'RETAIL', title: 'Second Shop' }); await W.next(e); await W.place(e); await W.next(e); await W.next(e); await W.next(e);
      check('C6', `the wizard is on its last step (${plan})`, /Ready to publish/.test(await W.heading(e)), await W.heading(e));
      await W.publish(e); await e.waitForTimeout(3000); const b = await text(e);
      check('C6', `a new storefront isn't published, the message says why (${plan})`, /Storefront requires TEAMS/.test(b) && /Upgrade to TEAMS/.test(b) && W.same(before, await all()), `${b.match(/Storefront requires TEAMS[\s\S]{0,260}/)?.[0].replace(/\n+/g, ' | ')}`); await shoot(e, `C6-create-refused-${tag}`, { full: false });
      await e.locator('div.sticky').getByRole('button', { name: /Save draft/ }).first().click(); await e.waitForTimeout(3000); const b2 = await text(e);
      check('C6', `nor saved as a draft (${plan})`, /Storefront requires TEAMS/.test(b2) && /create-sale/.test(e.url()) && W.same(before, await all()), `${e.url().replace(L.BASE, '')} ; ${(await all()).join(' , ')}`);
      // The same past the pages: every address that could make one.
      const post = await L.call(e, 'POST', '/sales', { title: 'Third Shop', saleType: 'RETAIL', saleSubtype: 'storefront', startDate: new Date(Date.now() + 864e5).toISOString(), endDate: new Date(Date.now() + 9e8).toISOString(), address: '1 Side St', city: 'Paw Paw', state: 'MI', zip: '49079' });
      const copy = await L.call(e, 'POST', `/sales/${id}/clone`);
      check('C6', `the server refuses a new one and a copy too (${plan})`, [post, copy].every((r) => r.status === 403 && r.data?.code === 'RETAIL_MODE_REQUIRES_TEAMS') && W.same(before, await all()), JSON.stringify([post, copy]));
      await e.close();
    });
    await step('C7', `turned into a dated sale, it can't go back ${tag}`, async () => {
      const e = await ctx.newPage(); await W.listen(e); await W.edit(ctx, id, e);
      await e.locator('#edit-saleType').selectOption({ value: 'YARD:yard' }); await e.waitForTimeout(300);
      await e.locator('#edit-startDate').fill(W.day(15)); await e.locator('#edit-endDate').fill(W.day(15)); await e.locator('#edit-startTime').fill('09:00'); await e.locator('#edit-endTime').fill('13:00');
      const ok = await W.save(e), y = await W.stored(id);
      check('C7', `the shop becomes a yard sale with dates (${plan})`, ok && y.status === 'PUBLISHED' && y.type === 'YARD' && !y.ongoing && y.start === W.iso(W.day(15), '09:00') && y.end === W.iso(W.day(15), '13:00') && y.photos.length === 3, JSON.stringify(y));
      const tries = [];
      for (const st of ['PUBLISHED', 'ENDED']) { // live, closed, and with the publish call itself
        const a = await L.call(e, 'PUT', `/sales/${id}`, { saleType: 'RETAIL', saleSubtype: 'storefront' }); tries.push(`${st} edit ${a.status} ${a.data?.code}`);
        if (st === 'PUBLISHED') tries.push(`close ${(await L.call(e, 'PATCH', `/sales/${id}/status`, { status: 'ENDED' })).status}`);
      }
      const p = await L.call(e, 'PATCH', `/sales/${id}/status`, { status: 'PUBLISHED', allowEmpty: true, saleType: 'RETAIL', saleSubtype: 'storefront', isOngoing: true }); tries.push(`publish with a storefront in it ${p.status}`);
      const o = await L.call(e, 'PUT', `/sales/${id}`, { isOngoing: true, title: 'Side Door' }); tries.push(`edit "always open" ${o.status}`);
      const z = await W.stored(id);
      check('C7', `no call makes it a storefront again (${plan})`, tries.filter((x) => /edit 403 RETAIL_MODE_REQUIRES_TEAMS/.test(x)).length === 2 && z.type === 'YARD' && !z.ongoing, `${tries.join(' ; ')} ; ${JSON.stringify(z)}`); await e.close();
    });
    await ctx.close(); await anon.close();
  }
});
