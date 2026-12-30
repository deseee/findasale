// The fixes of the last round, one by one, at both widths and in both themes where they can be seen.
const L = require('../lib.cjs');
const { db, H, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call, pix, readable } = L;
const VASE = 'Signed Studio Vase', TEAPOT = 'Rare Silver Teapot', CHAIR = 'Oak Side Chair', LAMP = 'Brass Desk Lamp';
const geo = { geolocation: { latitude: 42.9634, longitude: -85.6681 }, permissions: ['geolocation'] };
const LINE = 'cqaline000000000000000000', LONG = 'Bartholomew Featherstonehaugh-Montgomery';
const PHONE = CONFIGS.filter(([v]) => v === 'phone');
/** Rarity badge and heart of every item card on the page, with how they lie. */
const cards = (page, sel = 'main a[href^="/items/"]') => page.evaluate((sel) => [...document.querySelectorAll(sel)].map((card) => {
  const box = (e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round); };
  const badge = [...card.querySelectorAll('span,div')].filter((e) => /^\W*(Uncommon|Rare|Legendary)(\s*\(.*\))?$/i.test(e.textContent.trim())).pop();
  const scope = card.querySelector('button') ? card : card.parentElement; const heart = [...scope.querySelectorAll('button')].find((b) => /save|favorite|heart|wishlist/i.test(b.getAttribute('aria-label') || b.title || '') || b.querySelector('svg'));
  const c = box(card), b = badge && box(badge), h = heart && box(heart);
  return { id: card.getAttribute('href').split('/').pop(), badge: badge ? badge.textContent.trim().replace(/^\W+/, '') : '', b, h, overlap: b && h ? Math.max(0, Math.min(b[2], h[2]) - Math.max(b[0], h[0])) * Math.max(0, Math.min(b[3], h[3]) - Math.max(b[1], h[1])) : null, inside: !b || (b[0] >= c[0] && b[2] <= c[2] + 1) };
}), sel);
const ready = async (page) => { await page.waitForFunction(() => !document.querySelector('main .animate-pulse, .min-h-screen .animate-pulse'), null, { timeout: 12000 }).catch(() => {}); await page.waitForTimeout(400); };

main(async () => {
  for (const r of ['new', 'scout', 'ranger', 'sage', 'gm', 'gmfraud', 'payer', 'pro', 'team', 'station']) await step('10-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });
  // Two items switched to Legendary an hour ago: a common one, and one its price had made Rare. And a Rare one that isn't.
  const soon = new Date(Date.now() + 11 * H);
  await db.item.update({ where: { id: 'qa-switch' }, data: { isLegendary: true, legendaryVisibleAt: soon, rarity: 'COMMON' } });
  await db.item.update({ where: { id: 'qa-rare' }, data: { isLegendary: true, legendaryVisibleAt: soon, rarity: 'RARE', createdAt: new Date(Date.now() - 24 * H) } });
  await db.item.update({ where: { id: 'qa-lot-one' }, data: { rarity: 'RARE' } });
  await db.item.update({ where: { id: 'qa-lamp' }, data: { isLegendary: true, rarity: 'RARE' } }); // switched long ago: open to everyone
  // Turning the switch on starts a hold of 12 hours in the database itself, so the times are set afterwards.
  for (const [id, at] of [['qa-switch', soon], ['qa-rare', soon], ['qa-lamp', new Date(Date.now() - 20 * H)]]) await db.item.update({ where: { id }, data: { legendaryVisibleAt: at } });

  await step('10.2', 'Show Results in the phone filter drawer', async () => {
    for (const [view, theme] of PHONE) {
      const ctx = await context(view, theme, 'new'); const page = await open(ctx, '/search?q=good&tab=items'); await ready(page);
      await page.getByRole('button', { name: /filter/i }).first().click(); await page.waitForTimeout(500);
      const d = page.locator('[role="dialog"][aria-label="Search filters"]');
      await d.locator('label').filter({ hasText: /^Legendary/ }).locator('input').check(); await settle(page, 700); await pix(page, `drawer-open-${view}-${theme}`);
      const b = await d.getByRole('button', { name: 'Show Results' }).boundingBox();
      await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); await page.waitForTimeout(700);
      const ids = (await cards(page)).map((c) => c.id);
      check('10.2', `a tap on Show Results closes the drawer on the results (${theme})`, !(await d.count()) && ids.length > 0 && ids.every((i) => i === 'qa-lamp') && /Showing 1–1 of 1 item/.test(await text(page)), `button ${JSON.stringify(b)} of ${L.VIEWS.phone.height} ; items ${ids.join(', ')} ; ${((await text(page)).match(/Showing[^\n]*/) || [''])[0]}`);
      await pix(page, `drawer-results-${view}-${theme}`, page.locator('main a[href^="/items/"]').first()); await ctx.close();
    }
  });

  await step('10.3', 'heart and rarity badge', async () => {
    for (const [view, theme] of CONFIGS) for (const t of ['', '&tab=items']) {
      const ctx = await context(view, theme, 'payer'); const page = await open(ctx, '/search?q=good&rarity=RARE_OR_LEGENDARY' + t); await ready(page); const c = await cards(page), where = t ? 'Items tab' : 'All tab';
      check('10.3', `${where}: every Rare or Legendary card has its badge and its heart, clear of each other (${view} ${theme})`, c.length >= 4 && c.every((x) => x.badge && x.h && x.overlap === 0 && x.inside), JSON.stringify(c.slice(0, 5)));
      await pix(page, `card-badges-${t ? 'items' : 'all'}-${view}-${theme}`, page.locator('main a[href="/items/qa-lamp"]').first());
      if (view === 'phone' && theme === 'light') {
        const heart = page.locator('main a[href="/items/qa-lot-one"]').first().locator('xpath=ancestor-or-self::*[.//button][1]').locator('button').first(); const n0 = await db.favorite.count({ where: { userId: 'qa-payer', itemId: 'qa-lot-one' } });
        await heart.tap(); await settle(page, 900); const n1 = await db.favorite.count({ where: { userId: 'qa-payer', itemId: 'qa-lot-one' } });
        check('10.3', `${where}: the heart works`, n0 !== n1 && /\/search/.test(page.url()), `favorite rows ${n0} then ${n1} ; ${page.url().replace(L.BASE, '')}`);
      }
      await ctx.close();
    }
  });

  await step('10.4', 'one Legendary rule everywhere', async () => {
    const ctx = await context('desk', 'light', 'payer'); const page = await open(ctx, '/shopper/rare-finds'); await ready(page);
    const feed = async () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('a[href*="/item"]')].map((a) => [a.getAttribute('href').split('/').pop(), (a.innerText.match(/(Rare|Legendary)[^\n]*/) || ['no badge'])[0]])));
    const is = (o, id, re) => re.test(o[id] || '');
    const all = await feed(); const head = () => page.getByRole('button', { name: /All Rarities/ }).innerText(); const h0 = await head();
    check('10.4', 'Rare Finds lists the switched items as Legendary and the Rare one as Rare', is(all, 'qa-switch', /^Legendary/) && is(all, 'qa-rare', /^Legendary/) && is(all, 'qa-lamp', /^Legendary/) && is(all, 'qa-lot-one', /^Rare/), JSON.stringify(all), await shoot(page, 'rare-finds-all-desk-light', { full: false }));
    await page.getByRole('button', { name: '🟣 Rare' }).click(); await settle(page, 900); await ready(page); const rare = await feed(), h1 = await head(); await shoot(page, 'rare-finds-rare-desk-light', { full: false });
    check('10.4', 'the Rare button leaves only Rare items', is(rare, 'qa-lot-one', /^Rare/) && !Object.values(rare).some((b) => /Legendary/.test(b)) && !('qa-rare' in rare) && !('qa-lamp' in rare), JSON.stringify(rare));
    await page.getByRole('button', { name: '⭐ Legendary' }).click(); await settle(page, 900); await ready(page); const leg = await feed(), h2 = await head(); await shoot(page, 'rare-finds-legendary-desk-light', { full: false });
    check('10.4', 'the Legendary button leaves only Legendary items', ['qa-switch', 'qa-rare', 'qa-lamp'].every((i) => is(leg, i, /^Legendary/)) && !('qa-lot-one' in leg), JSON.stringify(leg));
    check('10.4', 'the number on "All Rarities" stays the number of all', h0 === h1 && h1 === h2, `${h0} ; on Rare: ${h1} ; on Legendary: ${h2}`);
    await page.locator('a[href*="/item"]').filter({ hasText: VASE }).first().click(); await settle(page, 1500); const b = await text(page);
    check('10.4', 'pressing a Rare Finds card opens the item', /\/items\/qa-switch$/.test(page.url()) && b.includes(VASE) && !/404|could not be found|page not found/i.test(b), `${page.url().replace(L.BASE, '')} ; ${b.slice(0, 200)}`, await shoot(page, 'rare-finds-card-opened-desk-light', { full: false }));
    // The same item on every page that shows a badge.
    const seen = {};
    for (const [id, title] of [['qa-switch', VASE], ['qa-rare', TEAPOT]]) {
      await open(ctx, `/items/${id}`, { page }); await ready(page); seen[`item page ${id}`] = await page.evaluate(() => [...document.querySelectorAll('span[title$="Item"]')].map((s) => s.title).join('+') || 'none');
      if (id === 'qa-rare') await pix(page, 'switched-item-page-desk-light');
      for (const [w, u] of [['search All tab', `/search?q=${encodeURIComponent(title)}`], ['search Items tab', `/search?q=${encodeURIComponent(title)}&tab=items`]]) { await open(ctx, u, { page }); await ready(page); seen[`${w} ${id}`] = (await cards(page)).find((c) => c.id === id)?.badge || 'none'; }
    }
    await open(ctx, '/sales/cqamain000000000000000000', { page }); await ready(page); await page.waitForTimeout(800);
    for (const [id, title] of [['qa-switch', VASE], ['qa-rare', TEAPOT]]) seen[`sale page ${id}`] = await page.evaluate(([id]) => { const a = document.querySelector(`a[href="/items/${id}"]`); const c = a && a.parentElement; return c ? ((c.innerText.match(/\b(Legendary|Rare)\b/i) || ['none'])[0]) : 'no card'; }, [id, title]);
    await pix(page, 'switched-item-sale-page-desk-light', page.locator('a[href="/items/qa-rare"]').first());
    await open(ctx, '/shopper/dashboard', { page }); await ready(page); const dash = await feed(); seen['dashboard feed qa-switch'] = (dash['qa-switch'] || 'not among its four').slice(0, 20); seen['dashboard feed qa-rare'] = (dash['qa-rare'] || 'not among its four').slice(0, 20);
    check('10.4', 'the badge says Legendary on every page', Object.values(seen).every((v) => /^Legendary( Item)?$|^LEGENDARY$|not among/i.test(v)), JSON.stringify(seen));
    const dl = page.locator('a[href*="/item"]').filter({ hasText: /Vase|Teapot|Lamp|Chair/ }).first();
    if (await dl.count()) { const href = await dl.getAttribute('href'); await dl.click(); await settle(page, 1500); check('10.4', 'pressing a Rare Finds card on the dashboard opens the item', /\/items\//.test(page.url()) && !/404|could not be found|page not found/i.test(await text(page)), `${href} -> ${page.url().replace(L.BASE, '')} ; ${(await text(page)).slice(0, 120)}`); }
    // "Rare" filter in search.
    for (const t of ['', '&tab=items']) {
      await open(ctx, '/search?q=good&rarity=RARE' + t, { page }); await ready(page); const r = (await cards(page)).map((c) => `${c.id}=${c.badge}`);
      await open(ctx, '/search?q=good&rarity=LEGENDARY' + t, { page }); await ready(page); const g = (await cards(page)).map((c) => `${c.id}=${c.badge}`);
      check('10.4', `${t ? 'Items' : 'All'} tab: the Rare filter leaves the switched items out, the Legendary filter has them`, r.length === 1 && r[0] === 'qa-lot-one=Rare' && ['qa-switch', 'qa-rare', 'qa-lamp'].every((i) => g.includes(`${i}=Legendary`)) && !g.some((x) => /Rare$/.test(x)), `Rare: ${r.join(', ')} ; Legendary: ${g.join(', ')}`);
    }
    // Bought ones on the Loot Legend page.
    await db.purchase.create({ data: { userId: 'qa-payer', itemId: 'qa-lamp', saleId: 'cqamain000000000000000000', amount: 45, status: 'PAID' } });
    await open(ctx, '/shopper/loot-legend', { page }); const ll = await text(page); check('10.4', 'Loot Legend counts a bought item that was switched to Legendary', ll.includes(LAMP) && /LEGENDARY/.test(ll), ll.slice(0, 300), await shoot(page, 'loot-legend-bought-desk-light', { full: false }));
    await ctx.close();
    for (const [view, theme] of CONFIGS.slice(1)) { const c = await context(view, theme, 'payer'); const p = await open(c, '/shopper/rare-finds'); await ready(p); await shoot(p, `rare-finds-all-${view}-${theme}`, { full: false }); await readable(p, '10.4', `Rare Finds is readable (${view} ${theme})`, '.max-w-6xl'); await c.close(); }
    // The organizer's own view of the sale page.
    const o = await context('desk', 'light', 'pro'); const op = await open(o, '/sales/cqamain000000000000000000'); await ready(op); await op.waitForTimeout(800);
    const own = await op.evaluate(() => { const a = document.querySelector('a[href="/items/qa-rare"]'); return a ? ((a.parentElement.innerText.match(/\b(Legendary|Rare)\b/i) || ['none'])[0]) : 'no card'; });
    check('10.4', "the organizer's own sale page says Legendary too", /legendary/i.test(own), own); await o.close();
    const j = await (await fetch(`${L.BASE}/api/items/search?q=good&rarity=RARE&limit=100`)).json(); check('10.4', 'the answers tell a shopper nothing about the switch itself', !/isLegendary|legendaryVisibleAt/.test(JSON.stringify(j)), JSON.stringify(j.data?.[0] || {}).slice(0, 300));
  });

  await step('10.5', 'ranks page of a flagged Grandmaster', async () => {
    const own = (page) => page.evaluate(() => { const p = [...document.querySelectorAll('main *, body *')].filter((e) => !e.children.length && /^(YOUR CURRENT RANK|Current Rank|Your Rank|Current)$/i.test(e.textContent.trim())); return { marks: p.length, line: [...document.querySelectorAll('li,p,span')].filter((e) => /Hunt Pass included free/.test(e.textContent) && !e.children.length).map((e) => e.textContent.trim()) }; });
    for (const [role, want] of [['gmfraud', false], ['gm', true], ['new', true]]) for (const [view, theme] of role === 'gmfraud' ? CONFIGS : [['desk', 'light']]) {
      const ctx = await context(view, theme, role); const page = await open(ctx, '/shopper/ranks'); const r = await own(page), has = /Hunt Pass included free/.test(await text(page));
      check('10.5', `${role} ${want ? 'reads that Grandmaster includes the pass' : 'is not told that the pass is included'} (${view} ${theme})`, has === want, JSON.stringify(r), await shoot(page, `ranks-${role}-${view}-${theme}`, { full: false })); await ctx.close();
    }
  });

  await step('10.6', 'rank card of every rank', async () => {
    for (const role of ['new', 'scout', 'ranger', 'sage', 'gm']) for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, role); const page = await open(ctx, '/shopper/dashboard'); await ready(page);
      const res = await page.evaluate(() => {
        const nums = (c) => (c.match(/[\d.]+/g) || []).map(Number), lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const over = (top, under) => { const a = top.length > 3 ? top[3] : 1; return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)); };
        const link = [...document.querySelectorAll('a')].find((a) => /See all perks/.test(a.innerText)); let card = link; while (card && !/gradient/.test(getComputedStyle(card).backgroundImage)) card = card.parentElement; if (!card) return null;
        const behind = []; for (let n = card.parentElement; n; n = n.parentElement) { const c = nums(getComputedStyle(n).backgroundColor); if (c.length < 4 || c[3] > 0) { behind.push(c); if (c.length < 4 || c[3] === 1) break; } }
        let under = [255, 255, 255]; for (const c of behind.reverse()) under = over(c, under);
        const stops = [...getComputedStyle(card).backgroundImage.matchAll(/rgba?\([^)]*\)/g)].map((m) => over(nums(m[0]), under));
        return [...card.querySelectorAll('p,span,a,h1')].filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && /[\w]/.test(n.textContent))).map((e) => {
          let bgs = stops; const own = []; for (let n = e; n && n !== card; n = n.parentElement) { const s = getComputedStyle(n); if (/gradient/.test(s.backgroundImage)) { own.length = 0; bgs = [...s.backgroundImage.matchAll(/rgba?\([^)]*\)/g)].map((m) => over(nums(m[0]), stops[0])); break; } const c = nums(s.backgroundColor); if (c.length < 4 || c[3] > 0) own.push(c); }
          const f = nums(getComputedStyle(e).color); return { s: e.innerText.slice(0, 40), ratio: Math.min(...bgs.map((b) => { let bg = b; for (const c of [...own].reverse()) bg = over(c, bg); const [x, y] = [lum(over(f, bg)), lum(bg)].sort((p, q) => q - p); return Math.round((x + 0.05) / (y + 0.05) * 100) / 100; })) };
        });
      });
      const faint = (res || []).filter((r) => r.ratio < 4.45);
      check('10.6', `rank card of ${role} is readable (${view} ${theme})`, Array.isArray(res) && res.length >= 6 && !faint.length, JSON.stringify(faint.length ? faint : res).slice(0, 700)); await pix(page, `rank-card-${role}-${view}-${theme}`); await ctx.close();
    }
  });

  await step('10.7', 'texts of the pages that changed', async () => {
    for (const [view, theme] of CONFIGS) {
      let ctx = await context(view, theme, 'payer'); let page = await ctx.newPage();
      for (const [what, u, root] of [['search, All tab', '/search?q=good', 'main'], ['search, Sales tab', '/search?q=Sale&tab=sales', 'main'], ['search, Items tab', '/search?q=good&tab=items', 'main'], ['search with nothing found', '/search?q=zzqqxx', 'main'], ['empty search', '/search', 'main'], ['leaderboard', '/leaderboard', 'main'], ['League', '/shopper/league', 'main'], ['Loot Legend', '/shopper/loot-legend', 'main']]) {
        await open(ctx, u, { page }); await ready(page); await readable(page, '10.7', `${what} is readable (${view} ${theme})`, (await page.locator(root).count()) ? root : 'body');
      }
      await ctx.close(); ctx = await context(view, theme, 'pro'); page = await open(ctx, `/organizer/line-queue/${LINE}`); await readable(page, '10.7', `line page is readable (${view} ${theme})`, 'main'); await ctx.close();
    }
  });

  await step('10.8', 'one end date everywhere', async () => {
    // Paid until two in the morning London time: in Michigan that is still the evening before.
    const d = new Date(Date.now() + 20 * 24 * H); d.setUTCHours(2, 0, 0, 0); await db.user.update({ where: { id: 'qa-payer' }, data: { huntPassExpiry: d, huntPassCancelAtPeriodEnd: false } });
    const ctx = await context('phone', 'light', 'payer'); const page = await open(ctx, '/shopper/hunt-pass'); const day = /[A-Z][a-z]+ \d{1,2}, \d{4}/; const got = {};
    got.renews = ((await text(page)).match(/Renews on ([A-Z][a-z]+ \d{1,2}, \d{4})/) || [])[1];
    await page.getByRole('button', { name: 'Cancel Hunt Pass' }).first().click(); await page.waitForTimeout(400); got.question = ((await L.popup(page).innerText()).match(day) || [])[0];
    await L.popup(page).getByRole('button', { name: 'Cancel Hunt Pass' }).click();
    const toast = page.getByText(/is canceled and will not renew/).first(); await toast.waitFor({ timeout: 8000 }).catch(() => {}); got.message = ((await toast.innerText().catch(() => '')).match(day) || [])[0]; await pix(page, 'cancel-date-phone-light'); await settle(page, 700);
    const b = await text(page); got.page = (b.match(/perk until ([A-Z][a-z]+ \d{1,2}, \d{4})/) || [])[1]; got.undo = (b.match(/any time before ([A-Z][a-z]+ \d{1,2}, \d{4})/) || [])[1];
    await open(ctx, '/profile', { page }); got.profile = ((await text(page)).match(/Active until ([^\n]*)/) || [])[1];
    await open(ctx, '/notifications', { page }); got.notice = ((await text(page)).match(/perks until ([A-Z][a-z]+ \d{1,2}, \d{4})/) || [])[1];
    const want = d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    check('10.8', 'question, message, page, profile and notice all name the same day', Object.values(got).every((v) => v === want), `wanted ${want} ; ${JSON.stringify(got)}`);
    await call(page, 'POST', '/streaks/resume-huntpass'); await ctx.close();
  });

  await step('10.9a', 'leaderboard tabs', async () => {
    for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, 'new'); const page = await open(ctx, '/leaderboard'); const tabs = page.locator('button').filter({ hasText: /^(Top Shoppers|Top Organizers|Scout Leaderboard)$/ });
      const r = await tabs.evaluateAll((b) => b.map((x) => { const q = x.getBoundingClientRect(); return { t: x.innerText, l: Math.round(q.left), r: Math.round(q.right), h: Math.round(q.height), cut: x.scrollWidth > x.clientWidth + 1 }; }));
      const w = L.VIEWS[view].width; check('10.9a', `all three tabs on the screen, none cut (${view} ${theme})`, r.length === 3 && r.every((x) => x.l >= 0 && x.r <= w && !x.cut) && !(await L.overflow(page)), JSON.stringify(r), await shoot(page, `leaderboard-tabs-${view}-${theme}`, { full: false }));
      if (view === 'phone') for (const i of [1, 2, 0]) { await tabs.nth(i).tap(); await page.waitForTimeout(400); if (i) await pix(page, `leaderboard-tab${i + 1}-${view}-${theme}`); check('10.9a', `${r[i].t} opens (${theme})`, /amber/.test(await tabs.nth(i).getAttribute('class')) && !(await L.overflow(page)), (await text(page)).split('\n').slice(3, 12).join(' / ')); }
      await ctx.close();
    }
  });

  await step('10.9b', 'the teaser bar covers nothing', async () => {
    const MESSAGE = 'Hunt Pass gives you 1.5x XP on every action and a look at flash deals before they go live.';
    for (const [view, theme] of [...PHONE, ['desk', 'light']]) {
      const ctx = await context(view, theme, 'station', geo); await ctx.route('**/api/nudges', (r) => r.fulfill({ json: { nudges: [{ type: 'HUNT_PASS_TEASE', message: MESSAGE, priority: 5 }] } }));
      const bar = (page) => page.locator('div.fixed').filter({ hasText: 'flash deals before they go live' }).last();
      if (view === 'phone') for (const [what, u] of [['photo station', `/sales/${theme === 'light' ? 'cqaxp10000000000000000000' : 'cqaxp20000000000000000000'}/photo-station`], ['check-in', `/sales/${theme === 'light' ? 'cqaxp30000000000000000000' : 'cqaxp40000000000000000000'}/checkin`]]) {
        const page = await open(ctx, u); await settle(page, 2500); const n = await bar(page).count();
        check('10.9b', `${what}: no teaser bar while someone stands there with one button to press (${theme})`, n === 0, `bars ${n} ; ${(await text(page)).slice(0, 150)}`, await shoot(page, `teaser-${what.replace(' ', '-')}-${view}-${theme}`, { full: false }));
        if (what === 'photo station') { const s = await page.getByRole('button', { name: /Share Your Link/ }).evaluate((b) => { const r = b.getBoundingClientRect(), h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { top: Math.round(r.top), bottom: Math.round(r.bottom), free: b.contains(h) }; }).catch((e) => ({ e: e.message.slice(0, 80) })); check('10.9b', `photo station: the share button can be pressed where it stands (${theme})`, s.free === true, JSON.stringify(s)); }
        await page.close();
      }
      for (const u of ['/shopper/dashboard', '/shopper/hunt-pass', '/shopper/ranks', '/', '/sales/cqamain000000000000000000', '/items/qa-lot-ok', '/search?q=good', '/search?q=good&tab=items', '/shopper/saved-searches', '/profile', '/leaderboard']) {
        const page = await open(ctx, u); const b = bar(page); await b.waitFor({ timeout: 6000 }).catch(() => {});
        if (!(await b.count())) { check('10.9b', `${u}: the teaser bar shows (${view} ${theme})`, false, 'no bar'); await page.close(); continue; }
        if (theme === 'light' && ['/shopper/dashboard', '/items/qa-lot-ok'].includes(u)) await pix(page, `teaser-bar-${u.replace(/\W+/g, '-').replace(/^-/, '')}-${view}-${theme}`);
        const res = await page.evaluate(async () => {
          const inner = [...document.querySelectorAll('div.fixed')].filter((d) => /flash deals before they go live/.test(d.innerText)).pop().firstElementChild; const R = inner.getBoundingClientRect(); const hits = (r) => r.right > R.left + 1 && r.left < R.right - 1 && r.bottom > R.top + 1 && r.top < R.bottom - 1;
          const name = (e) => `${e.tagName} "${(e.innerText || e.getAttribute('aria-label') || '').trim().slice(0, 30)}"`;
          // Things that stay on the screen, like the bar itself: nothing may lie under it or over it.
          const fixed = [...document.querySelectorAll('body *')].filter((e) => getComputedStyle(e).position === 'fixed' && !e.contains(inner) && !inner.contains(e) && e.offsetWidth && e.getBoundingClientRect().height < innerHeight * 0.8 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).opacity !== '0' && getComputedStyle(e).pointerEvents !== 'none' && hits(e.getBoundingClientRect())).map(name);
          // Things that scroll: at the end of the page the last ones must be clear of the bar.
          window.scrollTo(0, document.documentElement.scrollHeight); await new Promise((r) => setTimeout(r, 500));
          const under = [...document.querySelectorAll('main button, main a[href], footer a[href]')].filter((e) => e.offsetParent && (e.innerText || '').trim() && hits(e.getBoundingClientRect())).map(name);
          return { bar: [Math.round(R.top), Math.round(R.bottom)], screen: innerHeight, fixed: [...new Set(fixed)].slice(0, 6), under: under.slice(0, 6) };
        });
        check('10.9b', `${u}: the bar covers nothing that cannot be scrolled clear (${view} ${theme})`, !res.fixed.length && (view === 'desk' || !res.under.length), JSON.stringify(res));
        if (u === '/shopper/dashboard') { await b.getByRole('button', { name: 'Dismiss nudge' }).click(); await page.waitForTimeout(300); check('10.9b', `it can be closed (${view} ${theme})`, (await bar(page).count()) === 0); }
        await page.close();
      }
      await ctx.close();
    }
  });

  await step('10.9c', "organizer's line page", async () => {
    await db.user.update({ where: { id: 'qa-line2' }, data: { name: LONG } });
    for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, 'pro'); const page = await open(ctx, `/organizer/line-queue/${LINE}`); const first = view === 'desk' && theme === 'light'; let b = await text(page);
      if (first) {
        check('10.9c', 'before the start: names the sale, says nobody is waiting, and does not talk about running it again', /Virtual Line\s*\n\s*Maple Street Estate Sale/.test(b) && /Nobody waiting/.test(b) && !/Call Next #/.test(b) && !/safe to run again/i.test(b), b.slice(0, 700), await shoot(page, 'line2-before-desk-light', { full: false }));
        await page.getByRole('button', { name: 'Start Line' }).click(); await page.waitForTimeout(400); await L.popup(page).getByRole('button', { name: 'Start Line' }).click(); await settle(page, 1200);
        for (const [i, u] of [[1, 'line1'], [2, 'line2'], [3, 'line3']]) await db.lineEntry.create({ data: { saleId: LINE, userId: `qa-${u}`, position: i, status: i === 3 ? 'NOTIFIED' : 'WAITING' } });
        await page.reload(); await settle(page, 900); b = await text(page);
      }
      const start = await page.getByRole('button', { name: /^Start Line/ }).evaluate((x) => ({ t: x.innerText, bg: getComputedStyle(x).backgroundColor, h: x.offsetHeight }));
      check('10.9c', `while it is open the start button steps back and says what it does (${view} ${theme})`, start.t === 'Start Line again (adds new check-ins)' && /rgba\(0, 0, 0, 0\)|transparent/.test(start.bg) && /Start Line is safe to run again\./.test(b) && /Call Next #1/.test(b), JSON.stringify(start), await shoot(page, `line2-open-${view}-${theme}`, { full: false }));
      const n = await page.evaluate((long) => { const e = [...document.querySelectorAll('p')].find((x) => x.innerText.trim() === long); if (!e) return null; const r = e.getBoundingClientRect(); return { cut: e.scrollWidth > e.clientWidth + 1 || getComputedStyle(e).textOverflow === 'ellipsis', left: Math.round(r.left), right: Math.round(r.right), lines: Math.round(r.height / parseFloat(getComputedStyle(e).lineHeight)) }; }, LONG);
      check('10.9c', `a long name can be read in full (${view} ${theme})`, n && !n.cut && n.right <= L.VIEWS[view].width && n.lines <= 3 && !(await L.overflow(page)), JSON.stringify(n)); if (view === 'phone') await pix(page, `line2-names-${view}-${theme}`, page.getByText(LONG).first());
      await ctx.close();
    }
  });

  await step('10.9d', 'subscribe window and card step', async () => {
    for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, 'new'); const page = await open(ctx, '/shopper/hunt-pass'); await page.getByRole('button', { name: 'Upgrade to Hunt Pass' }).first().click(); await page.waitForTimeout(500);
      const r = await page.evaluate(() => { const d = [...document.querySelectorAll('[role="dialog"]:not(#mobile-drawer)')].filter((x) => x.offsetWidth).pop(), q = d.getBoundingClientRect(); const boxes = [...d.querySelectorAll('div')].filter((x) => /shadow-xl/.test(x.className)).length; const b = [...d.querySelectorAll('button')].filter((x) => x.innerText.trim()).map((x) => { const y = x.getBoundingClientRect(); const range = document.createRange(); range.selectNodeContents(x); const lines = new Set([...range.getClientRects()].filter((z) => z.width > 1).map((z) => Math.round(z.top))).size; return { t: x.innerText.trim(), lines, h: Math.round(y.height), l: Math.round(y.left), r: Math.round(y.right) }; }); return { left: Math.round(q.left), right: Math.round(q.right), top: Math.round(q.top), bottom: Math.round(q.bottom), screen: [innerWidth, innerHeight], boxes, b, scrolls: d.scrollHeight > d.clientHeight + 1, early: /see Rare and Legendary items before everyone else/.test(d.innerText) }; });
      const go = r.b.find((x) => x.t === 'Continue to payment'); check('10.9d', `one box, on the screen, "Continue to payment" on one line (${view} ${theme})`, r.boxes === 0 && r.left >= 8 && r.right <= r.screen[0] - 8 && r.top >= 0 && r.bottom <= r.screen[1] && go && go.lines === 1 && go.h <= 52 && r.early, JSON.stringify(r)); await pix(page, `subscribe2-${view}-${theme}`);
      await page.keyboard.press('Escape'); await page.waitForTimeout(300); check('10.9d', `Escape closes it (${view} ${theme})`, !(await page.getByRole('button', { name: 'Continue to payment' }).count())); await ctx.close();
    }
  });

  await step('10.9e', 'check-in error card', async () => {
    for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, 'new', { geolocation: { latitude: 41.0, longitude: -85.0 }, permissions: ['geolocation'] }); const page = await open(ctx, '/sales/cqaxp20000000000000000000/checkin'); await page.waitForFunction(() => /Failed/.test(document.body.innerText), null, { timeout: 12000 }).catch(() => {});
      const r = await page.evaluate(() => { const h = [...document.querySelectorAll('div')].filter((d) => /rounded-lg shadow-lg/.test(d.className) && /Failed/.test(d.innerText)).pop(); if (!h) return null; const q = h.getBoundingClientRect(); return { left: Math.round(q.left), right: Math.round(innerWidth - q.right) }; });
      check('10.9e', `the card keeps a margin on both sides (${view} ${theme})`, r && r.left >= 12 && r.right >= 12 && Math.abs(r.left - r.right) <= 16, JSON.stringify(r), await shoot(page, `checkin-error-${view}-${theme}`, { full: false })); await ctx.close();
    }
  });

  await step('10.9f', "Collector's League table", async () => {
    for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, 'gm'); const page = await open(ctx, '/shopper/league'); await ready(page);
      const r = await page.evaluate(() => { const t = document.querySelector('table'); if (!t) return null; let b = t.parentElement; while (b !== document.body && getComputedStyle(b).overflowX === 'visible') b = b.parentElement; const q = b.getBoundingClientRect(); const cells = [...t.querySelectorAll('th,td')].map((c) => c.getBoundingClientRect()); return { table: Math.round(t.getBoundingClientRect().right), box: Math.round(q.right), screen: innerWidth, out: cells.filter((c) => c.right > Math.min(q.right, innerWidth) + 1).length, head: [...t.querySelectorAll('th')].map((h) => h.innerText).join('|') }; });
      check('10.9f', `every column is on the screen without scrolling sideways (${view} ${theme})`, r && r.out === 0 && r.head === 'Rank|Name|Level|XP', JSON.stringify(r)); if (view === 'phone') await pix(page, `league2-${view}-${theme}`, 'table'); await ctx.close();
    }
  });

  await step('10.9g', 'dismissed trial offer', async () => {
    const ctx = await context('phone', 'light', 'new'); const page = await open(ctx, '/shopper/loot-legend'); const offer = async () => /Try Hunt Pass FREE/.test(await text(page)); const before = await offer(); await pix(page, 'trial-offer-phone-light');
    await page.getByRole('button', { name: 'Dismiss' }).first().click(); await page.waitForTimeout(300); const after = await offer(); await page.reload(); await settle(page, 1200); const reload = await offer(); await open(ctx, '/shopper/dashboard', { page }); await open(ctx, '/shopper/loot-legend', { page }); const later = await offer();
    check('10.9g', 'dismissed: gone at once, after a reload and on the next visit', before && !after && !reload && !later, JSON.stringify({ before, after, reload, later }));
    const other = await context('phone', 'light', 'ranger'); const q = await open(other, '/shopper/loot-legend'); check('10.9g', 'another member still gets the offer', /Try Hunt Pass FREE/.test(await text(q))); await other.close(); await ctx.close();
  });

  await step('10.9h', 'search tab kept on reload', async () => {
    const ctx = await context('desk', 'light', 'new'); const page = await open(ctx, '/search?q=good'); await ready(page);
    const press = async (n) => { await page.locator('main button').filter({ hasText: new RegExp(`^${n}( \\(|$)`, 'i') }).first().click(); await settle(page, 800); };
    const active = () => page.evaluate(() => { const b = [...document.querySelectorAll('main button')].find((x) => /border-b-2/.test(x.className)); return b ? b.innerText.toLowerCase().replace(/[^a-z]/g, '') : ''; }); const said = [];
    for (const t of ['items', 'sales', 'items']) { await press(t); const u = page.url(); await page.reload(); await settle(page, 1200); said.push([t, await active(), /tab=(\w+)/.exec(u)?.[1]]); }
    check('10.9h', 'the open tab is in the address and is open again after a reload', said.every(([a, b, c]) => a === b && a === c), JSON.stringify(said));
    await page.locator('aside[aria-label="Search filters"] label').filter({ hasText: /^Legendary/ }).locator('input').check(); await settle(page, 900); await page.reload(); await settle(page, 1200);
    check('10.9h', 'with a filter on, tab and filter both stay', (await active()) === 'items' && /rarity=LEGENDARY/.test(page.url()) && (await cards(page)).every((c) => c.badge === 'Legendary'), page.url().replace(L.BASE, ''));
    await press('all'); check('10.9h', 'All keeps the short address and the filter', !/tab=/.test(page.url()) && /rarity=LEGENDARY/.test(page.url()) && (await page.locator('#rarity-select').inputValue()) === 'LEGENDARY', page.url().replace(L.BASE, ''));
    await page.locator('main a[href^="/items/"]').first().click(); await page.waitForURL(/\/items\//); await settle(page, 600); await page.goBack(); await settle(page, 1200); check('10.9h', 'Back from an item returns to the same tab', (await active()) === 'all' && /q=good/.test(page.url()), page.url().replace(L.BASE, ''));
    await press('items'); await page.locator('main a[href^="/items/"]').first().click(); await page.waitForURL(/\/items\//); await settle(page, 600); await page.goBack(); await settle(page, 1200); check('10.9h', 'Back from an item returns to the Items tab', (await active()) === 'items', `${await active()} ; ${page.url().replace(L.BASE, '')}`);
    await ctx.close();
  });

  await step('10.9i', 'own sale: no stamp, no badge', async () => {
    const go = async (role, sale) => { const ctx = await context('phone', 'light', role, geo); const page = await open(ctx, `/sales/${sale}/checkin`); await page.waitForFunction(() => !/Checking you in/.test(document.body.innerText), null, { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(600); const b = await text(page); await ctx.close(); return b; };
    const stamps = async (r) => (await db.shopperPassportStamp.findMany({ where: { userId: `qa-${r}` } })).map((s) => s.stampKey); const tally = async (r) => (await db.shopperStamp.findMany({ where: { userId: `qa-${r}`, type: 'ATTEND_SALE' } })).reduce((n, s) => n + s.count, 0); const badge = (r) => db.userBadge.count({ where: { userId: `qa-${r}`, badge: { name: 'LOCAL_LEGEND_49503' } } });
    for (const r of ['pro', 'team']) { const b = await go(r, LINE); check('10.9i', `${r} at the own sale gets no passport stamp`, /You run this sale/.test(b) && !/stamp|First Steps/i.test(b) && !(await stamps(r)).length && (await tally(r)) === 0, `${b.slice(0, 160)} ; ${(await stamps(r)).join(',') || 'no stamps'} ; tally ${await tally(r)}`); }
    const at = []; for (const n of [1, 2]) at.push(await go('pro', `cqaxp${n}0000000000000000000`));
    check('10.9i', 'two sales of others and the own one are not three visits: no Local Legend badge', (await badge('pro')) === 0 && !/Local Legend/.test(at.join(' ')), `badge ${await badge('pro')} ; stamps ${(await stamps('pro')).join(',')}`);
    check('10.9i', "someone else's sale does give the stamp", (await stamps('pro')).includes('FIRST_STEPS') && /First Steps/i.test(at[0]), at[0].slice(0, 250));
    const third = await go('pro', 'cqaxp30000000000000000000'); check('10.9i', 'the third sale of someone else in that area gives the badge', (await badge('pro')) === 1 && /Local Legend/.test(third), `badge ${await badge('pro')} ; ${third.slice(0, 300)}`);
  });
});
