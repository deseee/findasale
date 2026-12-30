// C. Storefronts and the plan they need.
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
const { db, context, open, settle, shoot, check, step, main, text, signIn } = L;
const sid = (id) => `cqa${id}`.padEnd(25, '0');
const status = (page) => page.locator('h1', { hasText: 'Edit Sale' }).innerText();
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
    await step('C4', `ended and reopened ${tag}`, async () => {
      const e = await ctx.newPage(); await W.listen(e); await W.edit(ctx, id, e);
      await e.getByRole('button', { name: 'Close Early' }).click(); await e.waitForTimeout(500);
      const ask = await L.popup(e).innerText().catch(() => 'no question'); await shoot(e, `C4-close-question-${tag}`, { full: false, health: false });
      check('C4', `closing asks first and says it can be reopened, whatever the plan (${plan})`, /You can reopen it later from your dashboard/.test(ask) && !/TEAMS/.test(ask), ask.replace(/\n+/g, ' | '));
      await L.popup(e).getByRole('button', { name: 'Confirm' }).click(); await e.waitForTimeout(2500);
      const ended = await W.stored(id); check('C4', `it closes (${plan})`, ended.status === 'ENDED', ended.status);
      await W.edit(ctx, id, e); await e.getByRole('button', { name: 'Reopen', exact: true }).click(); await e.waitForTimeout(1500);
      const seen = [];
      for (let k = 0; k < 2; k++) { const go = L.popup(e).getByRole('button', { name: /Reopen sale|Publish, then add items|Confirm/ }).first(); if (await go.isVisible().catch(() => false)) { seen.push((await L.popup(e).innerText()).replace(/\n+/g, ' | ')); await go.click(); await e.waitForTimeout(2000); } }
      const notice = await e.locator('form [role="alert"], [role="alert"]').allInnerTexts(); const s = await W.stored(id);
      check('C4', `a storefront they already have reopens on the ${plan}, unchanged and with no plan message`, s.status === 'PUBLISHED' && s.type === 'RETAIL' && !notice.some((x) => /TEAMS/.test(x)), `asked: ${seen.join(' // ') || 'nothing'} ; notice: ${notice.join(' / ').replace(/\n+/g, ' | ')} ; stored ${s.status}`);
      await shoot(e, `C4-reopened-${tag}`, { full: false });
      await W.edit(ctx, id, e); await e.getByRole('button', { name: 'Close Early' }).click(); await e.waitForTimeout(500); await L.popup(e).getByRole('button', { name: 'Confirm' }).click(); await e.waitForTimeout(2500); // and closed again
      let v = await W.visit(anon, id); console.log('ENDED STOREFRONT PAGE', tag, v.status, (await text(v.page)).slice(0, 400).replace(/\n+/g, ' | ')); await L.pix(v.page, `C4-ended-storefront-page-${tag}`); await v.page.close();
      // The way out without another plan: an ordinary sale with dates.
      await W.edit(ctx, id, e); await e.locator('#edit-saleType').selectOption({ value: 'YARD:yard' }); await e.waitForTimeout(300);
      await shoot(e, `C4-to-dated-sale-${tag}`, { full: false, at: '#edit-startDate' });
      await e.locator('#edit-startDate').fill(W.day(15)); await e.locator('#edit-endDate').fill(W.day(15)); await e.locator('#edit-startTime').fill('09:00'); await e.locator('#edit-endTime').fill('13:00');
      const ok = await W.save(e); await W.edit(ctx, id, e); await e.getByRole('button', { name: 'Reopen', exact: true }).click(); await e.waitForTimeout(1500);
      for (let k = 0; k < 2; k++) { const go = L.popup(e).getByRole('button', { name: /Reopen sale|Publish, then add items|Confirm/ }).first(); if (await go.isVisible().catch(() => false)) { await go.click(); await e.waitForTimeout(2000); } }
      const y = await W.stored(id);
      check('C4', `as a yard sale with dates it reopens on the ${plan}`, ok && y.status === 'PUBLISHED' && y.type === 'YARD' && !y.ongoing && y.start === W.iso(W.day(15), '09:00') && y.end === W.iso(W.day(15), '13:00') && y.photos.length === 3, JSON.stringify(y));
      v = await W.visit(anon, id, async (p) => (await W.when(p)).includes(W.long(W.day(15)))); check('C4', `visitors see it with its day (${plan})`, v.ok, `after ${v.seconds}s: ${await W.when(v.page)}`); await e.close();
    });
    await ctx.close(); await anon.close();
  }
});
