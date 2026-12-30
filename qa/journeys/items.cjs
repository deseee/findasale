// Item page: pieces in a lot, kit contents, hidden kit parts; edit page: confirm the number.
const L = require('../lib.cjs');
const { db, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call } = L;
const lot = (page) => page.locator('[data-testid="lot-piece-count"]');
const kit = (page) => page.locator('[data-testid="kit-contents"]');
main(async () => {
  for (const r of ['pro', 'team', 'new', 'payer']) await step('5-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });
  for (const [view, theme] of CONFIGS) {
    const ctx = await context(view, theme);
    const page = await ctx.newPage();
    const at = async (id) => open(ctx, `/items/${id}`, { page });
    await step('5.1', `lots ${view} ${theme}`, async () => {
      await at('qa-lot-ok');
      check('5.1', `confirmed count is shown ${view} ${theme}`, /This lot has 8 pieces, sold together\./.test(await lot(page).innerText().catch(() => '')), await lot(page).innerText().catch(() => 'missing'), await shoot(page, `item-lot-confirmed-${view}-${theme}`));
      if (view === 'desk' && theme === 'light') {
        const ld = await page.evaluate(() => [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => s.textContent).join('\n'));
        const og = await page.evaluate(() => [...document.querySelectorAll('meta[property^="og:"],meta[name="description"]')].map((m) => m.content).join(' | '));
        check('5.1', 'link preview and structured data say it too', /8 pieces/.test(ld) && /Lot of 8 pieces/.test(og), og);
      }
      await at('qa-lot-old');
      check('5.1', `unconfirmed old count is not shown ${view} ${theme}`, (await text(page)).includes('Vintage Drill Bits') && !(await lot(page).count()) && !/5 pieces/.test(await page.content()), '', await shoot(page, `item-lot-unconfirmed-${view}-${theme}`));
      if (view === 'desk' && theme === 'light') {
        await at('qa-lot-photo'); check('5.1', 'photo-grouped count is not shown', (await text(page)).includes('Grouped Photo Vases') && !(await lot(page).count()));
        await at('qa-lot-one'); check('5.1', 'a single item says nothing about pieces', (await text(page)).includes('Oak Side Chair') && !(await lot(page).count()));
      }
    });
    await step('5.2', `kits ${view} ${theme}`, async () => {
      await at('qa-kit');
      const k = await kit(page).innerText().catch(() => 'missing');
      check('5.2', `kit lists its contents ${view} ${theme}`, /What's in this kit/.test(k) && /3 pieces in total/.test(k) && /1 x Garden Trowel/.test(k) && /2 x Pruning Shears/.test(k) && !/not listed/.test(k), k, await shoot(page, `item-kit-${view}-${theme}`));
      await at('qa-kit2');
      const m = await kit(page).innerText().catch(() => 'missing');
      const src = await page.content();
      check('5.2', `hidden, held and draft parts are only counted ${view} ${theme}`, /5 pieces in total/.test(m) && /1 x Garden Trowel/.test(m) && /Plus 4 more pieces not listed by name/.test(m) && !/Hidden Brass Sprayer|Held Copper|Draft Seed Tin/.test(src), m, await shoot(page, `item-kit-hidden-part-${view}-${theme}`));
    });
    await ctx.close();
  }
  await step('5.3', 'who may read the hidden names', async () => {
    for (const [role, held, hidden] of [['new', false, false], ['payer', true, false], ['pro', true, true], ['team', true, true]]) {
      const ctx = await context('desk', 'light', role); const page = await open(ctx, '/items/qa-kit2');
      const m = await kit(page).innerText().catch(() => 'missing');
      check('5.3', `${role}: held part ${held ? 'named' : 'counted'}, hidden part ${hidden ? 'named' : 'counted'}`, /Held Copper/.test(m) === held && /Hidden Brass/.test(m) === hidden, m, await shoot(page, `item-kit-hidden-part-${role}-desk-light`, { full: false })); await ctx.close();
    }
  });
  await step('5.4', 'confirm the number on the edit page', async () => {
    for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, 'pro'); const page = await open(ctx, '/organizer/edit-item/qa-lot-old');
      const c = page.locator('[data-testid="lot-count-confirm"]');
      if (!(await c.isVisible().catch(() => false))) for (const b of await page.locator('button[aria-expanded="false"]').all()) await b.click().catch(() => {});
      await c.scrollIntoViewIfNeeded().catch(() => {});
      check('5.4', `edit page asks to confirm 5 pieces ${view} ${theme}`, /Shoppers do not see this number yet/.test(await c.innerText().catch(() => '')) && /Yes, 5 pieces per lot/.test(await c.innerText().catch(() => '')), await c.innerText().catch(() => 'missing'), await shoot(page, `edit-confirm-lot-${view}-${theme}`, { full: false }));
      if (view === 'desk' && theme === 'light') {
        await open(ctx, '/organizer/edit-item/qa-lot-ok', { page }); check('5.4', 'no question for a number already confirmed', (await page.locator('[data-testid="lot-count-confirm"]').count()) === 0);
      }
      await ctx.close();
    }
    const ctx = await context('phone', 'light', 'pro'); const page = await open(ctx, '/organizer/edit-item/qa-lot-old');
    const c = page.locator('[data-testid="lot-count-confirm"]');
    if (!(await c.isVisible().catch(() => false))) for (const b of await page.locator('button[aria-expanded="false"]').all()) await b.click().catch(() => {});
    await c.getByRole('button').click(); await settle(page, 1200);
    check('5.4', 'after confirming the question goes away', (await c.count()) === 0, (await text(page)).match(/Shoppers can now see[^\n]*/)?.[0] || '', await shoot(page, 'edit-confirmed-lot-phone-light', { full: false }));
    await page.reload(); await settle(page, 1200);
    check('5.4', 'still confirmed after reload', (await c.count()) === 0 && (await db.item.findUnique({ where: { id: 'qa-lot-old' } })).userEditedFields.includes('quantity'));
    await ctx.close();
    const anon = await context('phone', 'light'); const p = await open(anon, '/items/qa-lot-old');
    check('5.4', 'shoppers now see 5 pieces', /This lot has 5 pieces/.test(await lot(p).innerText().catch(() => '')), await lot(p).innerText().catch(() => 'missing')); await anon.close();
    const other = await context('desk', 'light', 'new'); const o = await open(other, '/items/qa-lot-ok');
    const r = await call(o, 'POST', '/items/qa-lot-photo/confirm-lot-count', { quantity: 4 }); check('5.4', "a shopper cannot confirm someone else's number", r.status === 403 || r.status === 404, JSON.stringify(r)); await other.close();
  });
});
