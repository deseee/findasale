// Early access: publish and switch in the organizer's browser, then who sees the items at each hour after publishing.
const L = require('../lib.cjs');
const { db, H, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call } = L;
const GOLD = 'Gold Pocket Watch', VASE = 'Signed Studio Vase', LAMP = 'Brass Desk Lamp';
const ROLES = ['', 'new', 'scout', 'ranger', 'sage', 'gmfraud', 'gm', 'gmtrial', 'payer'];
const HEAD = { '': 0, new: 0, scout: 1, ranger: 2, sage: 4, gmfraud: 6, gm: 99, gmtrial: 99, payer: 99 };
const row = (id) => db.item.findUnique({ where: { id }, select: { rarity: true, isLegendary: true, legendaryVisibleAt: true, earlyAccessUntil: true, draftStatus: true, createdAt: true } });
const hoursLeft = (d) => (d ? ((new Date(d) - Date.now()) / H).toFixed(2) : null);
/** Makes the item look as if it had been published `hours` ago: every hold time moves back by the same amount. */
const age = async (id, hours) => {
  const r = await row(id);
  const until = new Date(Date.now() + (12 - hours) * H);
  await db.item.update({ where: { id }, data: { legendaryVisibleAt: until, ...(r.earlyAccessUntil ? { earlyAccessUntil: until } : {}) } });
};
main(async () => {
  for (const r of ['pro', 'team', 'admin', ...ROLES.filter(Boolean)]) await step('4-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });
  const org = await context('desk', 'light', 'pro');

  await step('4.0', 'a favorite made before the switch', async () => {
    const ctx = await context('desk', 'light', 'scout');
    const page = await open(ctx, '/items/qa-switch');
    const heart = page.getByRole('button', { name: /Save/ }).filter({ hasText: /^.{0,3}\s*Save$/ }).first();
    await heart.click().catch((e) => console.log('heart', e.message.split('\n')[0]));
    await settle(page, 800);
    let n = await db.favorite.count({ where: { userId: 'qa-scout', itemId: 'qa-switch' } });
    check('4.0', 'Scout saves the vase with the heart button', n === 1, `${n} favorite rows ; buttons: ${(await page.locator('button').evaluateAll((b) => b.map((x) => x.getAttribute('aria-label') || x.title).filter(Boolean))).slice(0, 20).join(' | ')}`);
    if (!n) await db.favorite.create({ data: { userId: 'qa-scout', itemId: 'qa-switch' } });
    await open(ctx, '/shopper/favorites', { page });
    check('4.0', 'it is on the favorites page', (await text(page)).includes(VASE), '', await shoot(page, 'favorites-before-desk-light', { full: false }));
    await ctx.close();
  });

  await step('4.1', 'publish an item priced $650', async () => {
    const page = await open(org, '/organizer/edit-item/qa-draft-gold');
    await shoot(page, 'edit-item-draft-gold-desk-light');
    await page.locator('[data-testid="edit-item-action-bar"]').getByRole('button', { name: 'Publish', exact: true }).click(); await settle(page, 1500);
    const ok = page.getByRole('button', { name: /^(Publish|Publish anyway|Continue|Yes)/ });
    const r0 = await row('qa-draft-gold');
    if (r0.draftStatus !== 'PUBLISHED' && (await ok.count()) > 1) { await ok.last().click(); await settle(page, 1500); }
    const r = await row('qa-draft-gold');
    check('4.1', 'published as LEGENDARY with a 12 hour hold', r.draftStatus === 'PUBLISHED' && r.rarity === 'LEGENDARY' && Math.abs(hoursLeft(r.legendaryVisibleAt) - 12) < 0.1, JSON.stringify({ ...r, left: hoursLeft(r.legendaryVisibleAt), ea: hoursLeft(r.earlyAccessUntil) }), await shoot(page, 'edit-item-published-gold-desk-light', { full: false }));
    await page.close();
  });
  const SALE = '/sales/cqamain000000000000000000';
  const raw = async (url) => (await fetch(L.BASE + url)).text(); // what a link preview or a search engine gets
  const og = (h) => [...h.matchAll(/<meta property="og:title" content="([^"]*)"/g)].map((m) => m[1]).join(' + ') || 'no og:title';
  await step('4.2', 'pages opened before the switch', async () => {
    const ctx = await context('desk', 'light'); const p = await open(ctx, SALE); await open(ctx, '/items/qa-switch', { page: p }); await ctx.close();
    const s = await raw(SALE), i = await raw('/items/qa-switch');
    check('4.2', 'before the switch both pages name the vase', s.includes(VASE) && i.includes(VASE), `sale page source ${s.includes(VASE)} ; item ${og(i)}`);
  });
  await step('4.2', "the organizer's Legendary switch on a public item", async () => {
    const page = await open(org, '/organizer/edit-item/qa-switch');
    const box = page.locator('#isLegendary');
    await box.scrollIntoViewIfNeeded().catch(() => {});
    if (!(await box.isVisible().catch(() => false))) for (const b of await page.locator('button[aria-expanded="false"]').all()) await b.click().catch(() => {});
    await box.check();
    check('4.2', 'the switch explains 12 hours', /12 hours before regular release/.test(await text(page)), '', await shoot(page, 'edit-item-legendary-switch-desk-light', { full: false }));
    await page.getByRole('button', { name: 'Save Changes' }).click(); await settle(page, 1800);
    const r = await row('qa-switch');
    check('4.2', 'saved, and the item is held for 12 hours', r.isLegendary && Math.abs(hoursLeft(r.legendaryVisibleAt) - 12) < 0.1, JSON.stringify({ ...r, left: hoursLeft(r.legendaryVisibleAt) }));
    await page.reload(); await settle(page, 1200);
    check('4.2', 'switch still on after reload', await page.locator('#isLegendary').isChecked().catch(() => null));
    await page.close();
    for (const [view, theme] of CONFIGS.slice(1)) {
      const ctx = await context(view, theme, 'pro');
      const p = await open(ctx, '/organizer/edit-item/qa-switch');
      await p.locator('#isLegendary').scrollIntoViewIfNeeded().catch(() => {});
      await shoot(p, `edit-item-legendary-switch-${view}-${theme}`, { full: false }); await ctx.close();
    }
  });
  await step('4.3', 'the switch on a live auction', async () => {
    const page = await open(org, '/organizer/edit-item/qa-auction');
    const box = page.locator('#isLegendary');
    if (!(await box.isVisible().catch(() => false))) for (const b of await page.locator('button[aria-expanded="false"]').all()) await b.click().catch(() => {});
    await box.check(); await page.getByRole('button', { name: 'Save Changes' }).click(); await settle(page, 1800);
    const r = await row('qa-auction');
    const anon = await context('desk', 'light');
    const p = await open(anon, '/items/qa-auction');
    check('4.3', 'a live auction with bids stays visible to everyone', r.isLegendary && (await text(p)).includes('Live Auction Clock') && !(Number(hoursLeft(r.legendaryVisibleAt)) > 0), JSON.stringify({ ...r, left: hoursLeft(r.legendaryVisibleAt) }), await shoot(p, 'auction-legendary-desk-light', { full: false }));
    await anon.close(); await page.close();
  });

  const pages = {};
  for (const r of ROLES) { const ctx = await context('desk', 'light', r); pages[r] = { ctx, page: await ctx.newPage() }; }
  const go = async (page, url, want) => {
    await page.goto(L.BASE + url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction((w) => document.body.innerText.includes(w), want, { timeout: 9000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(250);
    return text(page);
  };
  for (const hours of [0.01, 6.5, 8.5, 10.5, 11.5, 12.1]) {
    await age('qa-draft-gold', hours); await age('qa-switch', hours);
    const wrong = { item: [], sale: [], search: [], html: [] }, seen = [];
    await Promise.all(ROLES.map(async (role) => {
      const { page } = pages[role];
      const should = hours + HEAD[role] >= 12;
      const name = role || 'signed-out';
      for (const [id, title] of [['qa-draft-gold', GOLD], ['qa-switch', VASE]]) {
        const b = await go(page, `/items/${id}`, should ? title : 'a');
        const sees = b.includes(title);
        if (sees) seen.push(`${name}:${id === 'qa-switch' ? 'switch' : 'gold'}`);
        if (sees !== should) { wrong.item.push(`${name} ${title} sees=${sees}`); console.log('ITEMPAGE', name, page.url(), b.slice(0, 400).replace(/\n+/g, ' | ')); }
        if (!should && (await page.content()).includes(title)) wrong.html.push(`${name} ${title}`);
        if (hours === 0.01 && id === 'qa-switch' && ['', 'new', 'payer', 'sage'].includes(role)) await shoot(page, `held-item-${name}-desk-light`, { full: false });
      }
      const s = await go(page, '/sales/cqamain000000000000000000', LAMP);
      if (!s.includes(LAMP)) { wrong.sale.push(`${name}: control item missing`); if (role === 'new') console.log('SALEPAGE', page.url(), s.slice(0, 1500).replace(/\n+/g, ' | ')); }
      for (const t of [GOLD, VASE]) if (s.includes(t) !== should) wrong.sale.push(`${name} ${t} sees=${!should}`);
      if (hours === 0.01 && ['new', 'payer'].includes(role)) await shoot(page, `sale-page-items-${name}-desk-light`);
      for (const [id, t] of [['qa-draft-gold', GOLD], ['qa-switch', VASE]]) {
        await go(page, `/search?q=${encodeURIComponent(t)}`, 'a');
        const hit = (await page.locator(`a[href*="/items/${id}"]`).count()) > 0;
        if (hit !== should) wrong.search.push(`${name} ${t} hit=${hit}`);
      }
    }));
    const label = `${hours}h after publishing`;
    check('4.4', `${label}: direct item link`, !wrong.item.length, wrong.item.join(' ; ') || `sees it: ${[...new Set(seen)].sort().join(', ') || 'nobody'}`);
    check('4.4', `${label}: item list on the sale page`, !wrong.sale.length, wrong.sale.join(' ; '));
    check('4.4', `${label}: search`, !wrong.search.length, wrong.search.join(' ; '));
    check('4.4', `${label}: the page source of a hidden item holds no title`, !wrong.html.length, wrong.html.join(' ; '));
    const [rs, ri, rg] = [await raw(SALE), await raw('/items/qa-switch'), await raw('/items/qa-draft-gold')];
    const pub = hours >= 12;
    check('4.10', `${label}: sale page source without signing in ${pub ? 'names' : 'does not name'} the held items`, rs.includes(VASE) === pub && rs.includes(GOLD) === pub, `vase ${rs.includes(VASE)}, watch ${rs.includes(GOLD)}`);
    check('4.10', `${label}: link preview of the switched item ${pub ? 'shows' : 'hides'} it`, ri.includes(VASE) === pub, `${og(ri)} ; price in source ${/"price":"?60/.test(ri)} ; photo in source ${ri.includes('qa-item.jpg')}`);
    check('4.10', `${label}: link preview of the new listing ${pub ? 'shows' : 'hides'} it`, rg.includes(GOLD) === pub, og(rg));
    const favs = await go(pages.scout.page, '/shopper/favorites', hours > 11 ? VASE : 'a');
    check('4.5', `${label}: Scout's older favorite is ${hours + 1 >= 12 ? 'shown' : 'left out'}`, favs.includes(VASE) === hours + 1 >= 12, '', hours === 0.01 ? await shoot(pages.scout.page, 'favorites-held-desk-light', { full: false }) : '');
    if (hours === 0.01) {
      const p = pages.new.page;
      const r = await call(p, 'POST', '/favorites/item/qa-switch');
      const r2 = r.status === 404 && /Cannot|not found/i.test(JSON.stringify(r.data)) ? r : r;
      check('4.5', 'saving a hidden item by request gives nothing away', !JSON.stringify(r2.data || '').includes(VASE) && !(await db.favorite.count({ where: { userId: 'qa-new', itemId: 'qa-switch' } })), JSON.stringify(r2).slice(0, 300));
      const api = await call(p, 'GET', '/items/qa-switch');
      check('4.5', 'asking the server for a hidden item gives nothing away', !JSON.stringify(api.data || '').includes(VASE), JSON.stringify(api).slice(0, 300));
      for (const who of ['pro', 'team', 'admin']) {
        const ctx = await context('desk', 'light', who); const q = await ctx.newPage();
        const b = await go(q, '/items/qa-switch', VASE);
        check('4.6', `${who} sees the held item`, b.includes(VASE), '', who === 'pro' ? await shoot(q, 'held-item-owner-desk-light', { full: false }) : ''); await ctx.close();
      }
      for (const [view, theme] of CONFIGS.slice(1)) for (const role of ['new', 'payer']) {
        const ctx = await context(view, theme, role); const q = await open(ctx, '/items/qa-switch');
        await shoot(q, `held-item-${role}-${view}-${theme}`, { full: view === 'phone' }); await ctx.close();
      }
    }
  }
  await step('4.7', 'Rare items keep 6 hours', async () => {
    const see = async (role) => (await go(pages[role].page, '/items/qa-rare', 'Rare Silver Teapot')).includes('Rare Silver Teapot');
    const at0 = { anon: await see(''), new: await see('new'), sage: await see('sage'), payer: await see('payer'), gm: await see('gm') };
    check('4.7', 'just listed: only Hunt Pass and Grandmaster', !at0.anon && !at0.new && !at0.sage && at0.payer && at0.gm, JSON.stringify(at0));
    await db.item.update({ where: { id: 'qa-rare' }, data: { createdAt: new Date(Date.now() - 5.8 * H) } });
    const at5 = { new: await see('new'), payer: await see('payer') };
    await db.item.update({ where: { id: 'qa-rare' }, data: { createdAt: new Date(Date.now() - 6.1 * H) } });
    const at6 = { anon: await see(''), new: await see('new') };
    check('4.7', 'hidden at 5.8h, open at 6.1h', !at5.new && at5.payer && at6.anon && at6.new, JSON.stringify({ at5, at6 }));
  });
  await step('4.8', 'switch off and on again after it was public', async () => {
    const page = await open(org, '/organizer/edit-item/qa-switch');
    await page.locator('#isLegendary').uncheck(); await page.getByRole('button', { name: 'Save Changes' }).click(); await settle(page, 1500);
    await page.locator('#isLegendary').check(); await page.getByRole('button', { name: 'Save Changes' }).click(); await settle(page, 1500);
    check('4.8', 'the item is not hidden a second time', (await go(pages[''].page, '/items/qa-switch', VASE)).includes(VASE), JSON.stringify(await row('qa-switch')));
  });
  await step('4.9', 'Rare Finds feed', async () => {
    await age('qa-switch', 1); await age('qa-draft-gold', 1);
    for (const [view, theme] of CONFIGS) { const ctx = await context(view, theme, 'payer'); const p = await open(ctx, '/shopper/rare-finds'); const b = await text(p); if (view === 'desk' && theme === 'light') check('4.9', 'a Hunt Pass member sees the held items in Rare Finds', b.includes(GOLD), b.slice(0, 500)); await shoot(p, `rare-finds-payer-${view}-${theme}`); await ctx.close(); }
  });
});
