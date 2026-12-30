// Search and early access, the rarity filter on every tab, saved searches.
const L = require('../lib.cjs');
const { db, H, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call, pix, readable } = L;
const GOLD = 'Gold Pocket Watch', GID = 'qa-draft-gold';
const ROLES = ['', 'new', 'scout', 'sage', 'payer', 'gm', 'gmtrial', 'gmfraud'];
const HEAD = { '': 0, new: 0, scout: 1, sage: 4, gmfraud: 6, gm: 99, gmtrial: 99, payer: 99 };
const age = (hours) => db.item.update({ where: { id: GID }, data: { legendaryVisibleAt: new Date(Date.now() + (12 - hours) * H), earlyAccessUntil: null } });
const link = (page, id = GID) => page.locator(`main a[href*="/items/${id}"]`);
const tab = async (page, name) => { await page.locator('main button').filter({ hasText: new RegExp(`^${name}( \\(|$)`, 'i') }).first().click(); await settle(page, 700); };
const inTab = async (page, id = GID) => { await page.waitForFunction(() => !document.querySelector('main .animate-pulse'), null, { timeout: 12000 }).catch(() => {}); await page.waitForTimeout(300); return (await link(page, id).count()) > 0; };
const titles = (page) => page.locator('main a[href^="/items/"]').evaluateAll((a) => [...new Set(a.map((x) => x.getAttribute('href')))].join(', '));
const inside = (page) => page.locator('main').innerText();

main(async () => {
  for (const r of ROLES.filter(Boolean)) await step('7-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });
  await db.item.update({ where: { id: GID }, data: { draftStatus: 'PUBLISHED', rarity: 'LEGENDARY' } });
  await db.item.update({ where: { id: 'qa-lot-one' }, data: { rarity: 'RARE' } }); // an older Rare item everyone sees
  await db.item.update({ where: { id: 'qa-lamp' }, data: { rarity: 'LEGENDARY', legendaryVisibleAt: new Date(Date.now() - 20 * H) } }); // a Legendary one long open

  for (const hours of [0.02, 8.5]) {
    await age(hours);
    const wrong = { all: [], items: [], category: [], surprise: [], cache: [] }, seen = [];
    await Promise.all(ROLES.map(async (role) => {
      const name = role || 'signed-out', should = hours + HEAD[role] >= 12;
      const ctx = await context('desk', 'light', role); const page = await ctx.newPage(); const heads = [];
      page.on('response', (r) => { if (/\/api\/(search|items\/search)/.test(r.url())) heads.push([r.url().replace(L.BASE, '').slice(0, 60), r.headers()['cache-control'] || 'none']); });
      await open(ctx, `/search?q=${encodeURIComponent('Pocket Watch')}`, { page });
      const a = await inTab(page); if (a !== should) wrong.all.push(`${name} ${a}`);
      if (a) seen.push(name);
      if (hours < 1 && ['payer', ''].includes(role)) await shoot(page, `search-held-all-${name}-desk-light`, { full: false });
      await tab(page, 'items');
      const b = await inTab(page); if (b !== should) wrong.items.push(`${name} ${b}`);
      if (hours < 1 && role === 'payer') await shoot(page, `search-held-items-${name}-desk-light`, { full: false });
      await open(ctx, '/categories/furniture', { page });
      const c = await inTab(page); if (c !== should) wrong.category.push(`${name} ${c} : ${await titles(page)}`);
      await open(ctx, '/surprise-me', { page });
      let d = false; for (let i = 0; i < 6 && !d; i++) { d = await inTab(page); if (!d) { await page.getByRole('button', { name: /Surprise me!|Show me more/ }).first().click(); await settle(page, 300); } }
      if (d !== should) wrong.surprise.push(`${name} ${d}`);
      if (role) { const bad = heads.filter(([, h]) => !/private/.test(h) || !/no-store/.test(h)); if (bad.length || heads.length < 4) wrong.cache.push(`${name}: ${heads.length} answers ; ${bad.map((x) => x.join(' ')).join(' , ')}`); }
      else console.log('SIGNED-OUT CACHE', heads.map((x) => x.join(' => ')).join(' ; '));
      await ctx.close();
    }));
    for (const [k, what] of [['all', 'search, All tab'], ['items', 'search, Items tab'], ['category', 'category page'], ['surprise', 'Surprise me'], ['cache', 'member answers carry private, no-store']])
      check('7.1', `${hours}h after publishing: ${what}`, !wrong[k].length, wrong[k].join(' ; ') || `finds it: ${seen.sort().join(', ')}`);
  }

  await step('7.2', 'switching accounts in the same browser', async () => {
    await age(0.02);
    const ctx = await context('desk', 'light', 'payer'); const page = await open(ctx, '/search?q=Pocket+Watch');
    check('7.2', 'the Hunt Pass member finds the watch', await inTab(page), await titles(page));
    await tab(page, 'items'); const first = await inTab(page);
    // Sign out and in with the site's own menu and form, without a page load in between, so what the page keeps in memory stays.
    await page.locator('button[aria-label^="User menu"]:visible').first().click(); await page.waitForTimeout(400);
    const mark = await page.evaluate(() => (window.__sameTab = Math.random()));
    await page.getByRole('button', { name: /(Sign|Log) ?out/i }).or(page.getByRole('menuitem', { name: /(Sign|Log) ?out/i })).first().click(); await settle(page, 1500);
    const outNow = page.url();
    await page.evaluate(() => window.next.router.push('/search?q=Pocket+Watch')); await settle(page, 1200);
    const anonAll = await inTab(page); if (anonAll) await shoot(page, 'search-leak-after-logout-desk-light', { full: false }); await tab(page, 'items'); const anonItems = await inTab(page);
    await page.evaluate(() => window.next.router.push('/login?redirect=/search?q=Pocket+Watch')); await settle(page, 900);
    await page.locator('input[type="email"]').first().fill('qa-new@example.com'); await page.locator('input[type="password"]').first().fill('Qa-Release-Check-1');
    await page.locator('form button[type="submit"]').first().click(); await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }); await settle(page, 1200);
    await page.evaluate(() => window.next.router.push('/search?q=Pocket+Watch')); await settle(page, 1200);
    const all = await inTab(page); await tab(page, 'items'); const items = await inTab(page);
    const cat = []; for (const u of ['/categories/furniture', '/surprise-me']) { await page.evaluate((x) => window.next.router.push(x), u); await settle(page, 1200); cat.push(`${u} ${await inTab(page)}`); }
    const same = (await page.evaluate(() => window.__sameTab)) === mark;
    check('7.2', 'nobody after the member sees the member\'s results', first && !anonAll && !anonItems && !all && !items && !cat.some((x) => /true/.test(x)), `member items ${first} ; signed out all ${anonAll} items ${anonItems} ; INITIATE all ${all} items ${items} ; ${cat.join(' ; ')} ; same page memory ${same} ; after sign out ${outNow}`);
    await ctx.close();
  });

  await step('7.2b', 'the same with a slow session check', async () => {
    // On a slow connection the page asks for its list before it knows who is signed in. That answer already belongs to the member.
    const pages = [['/search?q=Pocket+Watch', 'All tab', ''], ['/search?q=Pocket+Watch', 'Items tab', 'items'], ['/categories/furniture', 'category page', ''], ['/surprise-me', 'Surprise me', '']];
    for (const [url, what, t] of pages) {
      const ctx = await context('desk', 'light', 'payer'); const page = await ctx.newPage();
      await page.route('**/api/auth/me', async (route) => { await new Promise((r) => setTimeout(r, 3500)); return route.fallback(); });
      await page.goto(L.BASE + url); await page.waitForTimeout(t ? 1500 : 6500); if (t) { await tab(page, t); await page.waitForTimeout(5000); }
      let member = await inTab(page);
      for (let i = 0; i < 12 && !member && what === 'Surprise me'; i++) { await page.getByRole('button', { name: /Surprise me!|Show me more/ }).first().click().catch(() => {}); await page.waitForTimeout(700); member = await inTab(page); } // it picks at random
      await page.unroute('**/api/auth/me');
      const out = page.locator('button:visible').filter({ hasText: /^\s*Logout\s*$/ }).first();
      for (let i = 0; i < 5 && !(await out.count()); i++) { await page.locator('button[aria-label^="User menu"]:visible').first().click(); await page.waitForTimeout(600); }
      await out.click(); await page.waitForURL(/login/, { timeout: 10000 }).catch(() => {}); await page.waitForTimeout(400);
      await page.evaluate((u) => window.next.router.push(u), url); await page.waitForTimeout(250);
      if (t) await page.locator('main button').filter({ hasText: /^items/i }).first().click().catch(() => {});
      let first = 0; const from = Date.now();
      while (Date.now() - from < 2500) { if (await link(page).count()) { first = first || Date.now() - from + 1; } await page.waitForTimeout(100); }
      const still = await inTab(page); const signedOut = (await page.locator('button[aria-label^="User menu"]:visible').count()) === 0;
      const truth = await page.evaluate(async () => JSON.stringify(await (await fetch('/api/search?q=Pocket+Watch')).json()).includes('qa-draft-gold'));
      check('7.2b', `${what}: signed out, the held item is not shown`, member && signedOut && !first && !still, `member saw it ${member} ; signed out ${signedOut} ; shown to the signed-out visitor ${first ? 'yes, after ' + first + ' ms' : 'no'} ; still there 2.5 s later ${still} ; the server gives it to a signed-out visitor ${truth}`, first ? await shoot(page, `search-leak-${what.replace(/ /g, '-').toLowerCase()}-desk-light`, { full: false }) : '');
      await ctx.close();
    }
  });

  await step('7.2c', 'item and sale page after the member signs out', async () => {
    for (const [url, what] of [['/items/qa-draft-gold', 'item page'], ['/sales/cqamain000000000000000000', 'sale page']]) {
      const ctx = await context('desk', 'light', 'payer'); const page = await open(ctx, url);
      await page.waitForFunction((t) => document.body.innerText.includes(t), GOLD, { timeout: 9000 }).catch(() => {});
      const member = (await text(page)).includes(GOLD);
      const out = page.locator('button:visible').filter({ hasText: /^\s*Logout\s*$/ }).first();
      for (let i = 0; i < 5 && !(await out.count()); i++) { await page.locator('button[aria-label^="User menu"]:visible').first().click(); await page.waitForTimeout(600); }
      await out.click(); await page.waitForURL(/login/, { timeout: 10000 }).catch(() => {}); await page.waitForTimeout(400);
      await page.evaluate((u) => window.next.router.push(u), url); await page.waitForTimeout(3000);
      const shown = (await text(page)).includes(GOLD); if (shown) await pix(page, `search-leak-${what.replace(' ', '-')}-desk-light`);
      await page.waitForTimeout(62000); const later = (await text(page)).includes(GOLD); await page.reload(); await settle(page, 1500);
      check('7.2c', `${what}: after signing out the held item is not shown`, member && !shown && !later, `member saw it ${member} ; signed out, 3 s ${shown} ; a minute later ${later} ; after a reload ${(await text(page)).includes(GOLD)}`);
      await ctx.close();
    }
  });

  await step('7.3', 'rarity filter, desktop', async () => {
    const ctx = await context('desk', 'light', 'new'); const page = await open(ctx, '/search?q=good');
    const everything = await titles(page);
    await page.locator('#rarity-select').selectOption('LEGENDARY'); await settle(page, 900);
    check('7.3', 'All tab: Legendary leaves only the Legendary item', (await inTab(page, 'qa-lamp')) && !(await inTab(page, 'qa-lot-ok')) && !(await inTab(page, 'qa-lot-one')), `before ${everything} ; after ${await titles(page)}`, await shoot(page, 'search-rarity-all-desk-light', { full: false }));
    check('7.3', 'it is in the address', /rarity=LEGENDARY/.test(page.url()), page.url());
    await page.reload(); await settle(page, 1200);
    check('7.3', 'still on after a reload', (await page.locator('#rarity-select').inputValue()) === 'LEGENDARY' && (await inTab(page, 'qa-lamp')) && !(await inTab(page, 'qa-lot-ok')), `${await page.locator('#rarity-select').inputValue()} ; ${await titles(page)}`);
    await tab(page, 'sales');
    const sel = page.locator('#rarity-select');
    check('7.3', 'Sales tab keeps the filter', (await sel.inputValue()) === 'LEGENDARY', `${await sel.inputValue()} ; sales: ${(await page.locator('main a[href^="/sales/"]').evaluateAll((a) => [...new Set(a.map((x) => x.innerText.split('\n')[0]))])).join(' | ').slice(0, 400)}`, await shoot(page, 'search-rarity-sales-desk-light', { full: false }));
    await tab(page, 'items');
    const box = page.locator('aside[aria-label="Search filters"] label').filter({ hasText: /^Legendary/ }).locator('input');
    check('7.3', 'Items tab: ticked, and only the Legendary item', (await box.isChecked()) && (await inTab(page, 'qa-lamp')) && !(await inTab(page, 'qa-lot-ok')), await titles(page), await shoot(page, 'search-rarity-items-desk-light', { full: false }));
    await pix(page, 'search-rarity-items-box-desk-light', page.locator('aside[aria-label="Search filters"] label').filter({ hasText: /^Legendary/ }));
    const rare = page.locator('aside[aria-label="Search filters"] label').filter({ hasText: /^Rare$/ }).locator('input');
    await rare.click(); await settle(page, 900);
    check('7.3', 'Items tab: Rare instead of Legendary', /rarity=RARE(&|$)/.test(page.url()) && (await inTab(page, 'qa-lot-one')) && !(await inTab(page, 'qa-lamp')), `${page.url()} ; ${await titles(page)}`);
    await page.reload(); await settle(page, 1200);
    // The open tab is kept on a reload now (it used to open All), so the script goes back to All itself.
    check('7.3', 'a reload on the Items tab opens the Items tab again, with its filter', (await page.locator('aside[aria-label="Search filters"]').count()) === 1 && (await inTab(page, 'qa-lot-one')) && !(await inTab(page, 'qa-lamp')), `${page.url()} ; ${await titles(page)}`);
    await tab(page, 'all');
    await page.locator('#rarity-select').selectOption('RARE_OR_LEGENDARY'); await settle(page, 900);
    check('7.3', 'Rare and Legendary shows both', (await inTab(page, 'qa-lot-one')) && (await inTab(page, 'qa-lamp')) && !(await inTab(page, 'qa-lot-ok')), await titles(page));
    // Save it, with a price of $20 to $300.50.
    await page.locator('#price-min').fill('20'); await page.locator('#price-max').fill('300.50'); await settle(page, 1200);
    check('7.4', 'prices in the address are cents', /priceMin=2000/.test(page.url()) && /priceMax=30050/.test(page.url()), page.url());
    await page.getByRole('button', { name: 'Save Search' }).click(); await settle(page, 900);
    const row = await db.savedSearch.findFirst({ where: { userId: 'qa-new' }, orderBy: { createdAt: 'desc' } });
    check('7.4', 'Save Search keeps the rarity', row?.filters?.rarity === 'RARE_OR_LEGENDARY', JSON.stringify(row?.filters));
    await open(ctx, '/shopper/saved-searches', { page });
    const b = await inside(page);
    check('7.4', 'the summary names the rarity and the right prices', /Rare and Legendary/.test(b) && /\$20–\$300\.50/.test(b), b.slice(0, 400), await shoot(page, 'saved-searches-desk-light', { full: false }));
    const run = page.getByRole('link', { name: /Run Search/ }).first(); const href = await run.getAttribute('href');
    await run.click(); await settle(page, 1500);
    check('7.4', 'Run Search opens with rarity and prices on', /rarity=RARE_OR_LEGENDARY/.test(href) && (await page.locator('#rarity-select').inputValue()) === 'RARE_OR_LEGENDARY' && (await page.locator('#price-min').inputValue()) === '20' && (await page.locator('#price-max').inputValue()) === '300.50' && (await inTab(page, 'qa-lamp')), `${href} ; ${await page.locator('#price-min').inputValue()} to ${await page.locator('#price-max').inputValue()} ; ${await titles(page)}`);
    // From the Items tab: its prices and rarity must be saved the same way.
    await tab(page, 'items'); await page.getByRole('button', { name: 'Save Search' }).click(); await settle(page, 900);
    const r2 = await db.savedSearch.findFirst({ where: { userId: 'qa-new' }, orderBy: { createdAt: 'desc' } });
    check('7.4', 'saved from the Items tab: same filters', r2.id !== row.id && r2.filters.rarity === 'RARE_OR_LEGENDARY' && Number(r2.filters.priceMin) === 2000 && Number(r2.filters.priceMax) === 30050, JSON.stringify(r2.filters));
    // An old saved search from before the prices were marked as cents.
    await db.savedSearch.create({ data: { userId: 'qa-new', name: 'old one in dollars', filters: { q: 'lamp', priceMin: 25, priceMax: 75 } } });
    await db.savedSearch.create({ data: { userId: 'qa-new', name: 'old one in cents', filters: { q: 'lamp', priceMin: 2500, category: 'Furniture' } } });
    await open(ctx, '/shopper/saved-searches', { page }); const o = await inside(page);
    check('7.4', 'older saved searches show the right prices', /\$25–\$75/.test(o) && /\$25\+/.test(o), o.slice(0, 700));
    const del = page.getByRole('button', { name: /Delete saved search old one in cents/ }); await del.click(); await settle(page, 700);
    check('7.4', 'deleting one works', !/old one in cents/.test((await inside(page)).replace(/Removed[^\n]*/g, '')) && !(await db.savedSearch.count({ where: { name: 'old one in cents' } })), '');
    await ctx.close();
    for (const [view, theme] of CONFIGS.slice(1)) { const c = await context(view, theme, 'new'); const p = await open(c, '/shopper/saved-searches'); await shoot(p, `saved-searches-${view}-${theme}`, { full: false }); await readable(p, '7.4', `saved searches are readable (${view} ${theme})`, 'ul.space-y-4'); await c.close(); }
  });

  await step('7.5', 'rarity filter, phone and dark', async () => {
    for (const [view, theme] of CONFIGS.slice(1)) {
      const ctx = await context(view, theme, 'payer'); const page = await open(ctx, '/search?q=good&rarity=RARE_OR_LEGENDARY');
      check('7.5', `All tab from a link ${view} ${theme}`, (await inTab(page, 'qa-lamp')) && !(await inTab(page, 'qa-lot-ok')), await titles(page), await shoot(page, `search-rarity-all-${view}-${theme}`, { full: false }));
      if (view === 'phone') {
        await page.locator('main button').filter({ hasText: /^Filters/ }).first().click(); await page.waitForTimeout(400);
        await pix(page, `search-filter-panel-${view}-${theme}`, '#rarity-select');
        check('7.5', `phone filter panel shows the rarity ${theme}`, (await page.locator('#rarity-select').inputValue()) === 'RARE_OR_LEGENDARY');
        await page.locator('main button').filter({ hasText: /^Filters/ }).first().click();
      }
      await tab(page, 'sales'); await shoot(page, `search-rarity-sales-${view}-${theme}`, { full: false });
      await tab(page, 'items');
      check('7.5', `Items tab from a link ${view} ${theme}`, (await inTab(page, 'qa-lamp')) && !(await inTab(page, 'qa-lot-ok')), await titles(page), await shoot(page, `search-rarity-items-${view}-${theme}`, { full: false }));
      if (view === 'phone') {
        const open1 = page.getByRole('button', { name: /filter/i }).first(); await open1.click(); await page.waitForTimeout(500);
        const d = page.locator('[role="dialog"][aria-label="Search filters"]');
        const box = d.locator('label').filter({ hasText: /^Rare and Legendary/ });
        await box.scrollIntoViewIfNeeded(); await pix(page, `search-items-drawer-${view}-${theme}`);
        check('7.5', `phone Items filters show it ticked ${theme}`, await box.locator('input').isChecked());
        const over = await d.getByRole('button', { name: 'Show Results' }).evaluate((b) => { const r = b.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { button: [Math.round(r.top), Math.round(r.bottom)], screen: innerHeight, hit: b.contains(hit) ? 'the button' : `${hit?.closest('nav') ? 'the bottom bar: ' : ''}${hit?.tagName} "${(hit?.innerText || '').slice(0, 20)}"` }; });
        check('7.5', `Show Results can be pressed ${theme}`, over.hit === 'the button', JSON.stringify(over));
        await d.getByRole('button', { name: 'Close filters' }).click({ timeout: 4000 }); await page.waitForTimeout(400);
        check('7.5', `the filter drawer closes ${theme}`, !(await d.count()));
      }
      await ctx.close();
    }
  });

  await step('7.7', 'rarity badge and heart on a result card', async () => {
    for (const [view, theme] of [['desk', 'light'], ['phone', 'dark']]) {
      const ctx = await context(view, theme, 'payer'); const page = await open(ctx, '/search?q=good&rarity=RARE_OR_LEGENDARY'); await inTab(page, 'qa-lamp');
      const hits = await page.evaluate(() => [...document.querySelectorAll('main a[href^="/items/"]')].map((card) => {
        const badge = [...card.querySelectorAll('*')].find((e) => !e.children.length && /^\W*(Rare|Legendary)$/.test(e.textContent.trim())) || [...card.querySelectorAll('span,div')].filter((e) => /^\W*(Rare|Legendary)$/.test(e.textContent.trim())).pop();
        const heart = card.querySelector('button svg') || (card.parentElement && card.parentElement.querySelector('button svg'));
        if (!badge || !heart) return null; const a = badge.getBoundingClientRect(), b = heart.getBoundingClientRect();
        return { title: card.innerText.split('\n').pop().slice(0, 30), badge: [a.left, a.top, a.right, a.bottom].map(Math.round), heart: [b.left, b.top, b.right, b.bottom].map(Math.round), overlap: Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)) };
      }).filter(Boolean));
      await pix(page, `search-card-badge-${view}-${theme}`, page.locator('main a[href="/items/qa-lamp"]').first());
      check('7.7', `the heart does not cover the rarity badge (${view} ${theme})`, hits.length > 0 && hits.every((h) => h.overlap < 4), JSON.stringify(hits.slice(0, 3))); await ctx.close();
    }
  });

  await step('7.6', 'bad rarity in the address', async () => {
    const ctx = await context('desk', 'light'); const page = await open(ctx, '/search?q=good&rarity=nonsense');
    check('7.6', 'a wrong value means no filter, not an error', (await inTab(page, 'qa-lot-ok')) && !/Search failed/.test(await text(page)), await titles(page)); await ctx.close();
  });
});
