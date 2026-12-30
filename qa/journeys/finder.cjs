// The item search of main together with early access: whole words, the start of a word, totals and filter counts that
// equal the lists for a visitor and for a member, Ending Soon, "See all", a category that covers several stored ones.
const L = require('../lib.cjs');
const { db, H, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call, pix, readable } = L;
const S = { main: 'cqamain000000000000000000', simple: 'cqasimple0000000000000000', line: 'cqaline000000000000000000', over: 'cqalineover00000000000000' };
const CATS = ['Kitchen', 'Kitchen:Tins', 'Kitchen & Dining', 'Kitchenware', 'Collectibles:Tins', 'Art & Decor'];
const CONDS = ['NEW', 'GOOD', 'USED', 'POOR']; // GOOD is an older word for Used, POOR for parts or repair
const POTS = Array.from({ length: 46 }, (_, i) => ({ id: `qa-pot-${i}`, held: i % 8 === 3, category: CATS[i % 6], condition: CONDS[i % 4], price: 5 + i, saleId: i % 10 === 0 ? S.over : [S.main, S.simple, S.line][i % 3] }));
const covers = (name, stored) => { const a = name.toLowerCase(), b = stored.toLowerCase(); return a === b || [':', ' &', ','].some((e) => b.startsWith(a + e)); };
const seen = (who) => POTS.filter((p) => who || !p.held);
const ids = (page) => page.locator('main a[href^="/items/"]').evaluateAll((a) => [...new Set(a.map((x) => x.getAttribute('href').split('/').pop()))]);
const ready = async (page) => { await page.waitForFunction(() => !document.querySelector('main .animate-pulse') && !document.querySelector('main [aria-busy="true"]'), null, { timeout: 12000 }).catch(() => {}); await page.waitForTimeout(350); };
const tab = async (page, name) => { await page.locator('main button').filter({ hasText: new RegExp(`^${name}( \\(|$)`, 'i') }).first().click(); await settle(page, 500); await ready(page); };
const showing = async (page) => ((await text(page)).match(/Showing (\d+)–(\d+) of (\d+) items?/) || []).slice(1).map(Number);
const same = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
const VIEWERS = [['', 'signed-out visitor'], ['payer', 'Hunt Pass member']];

main(async () => {
  for (const r of ['payer', 'new']) await step('11-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });
  const make = (id, title, x = {}) => db.item.create({ data: { id, title, description: 'From one household.', saleId: S.main, organizerId: x.saleId === S.simple ? 'qa-org-simple' : 'qa-org-pro', price: 20, category: 'Household', condition: 'USED', photoUrls: ['https://res.cloudinary.com/demo/qa-item.jpg'], draftStatus: 'PUBLISHED', embedding: [], createdAt: new Date(Date.now() - 24 * H), ...x } });
  const held = { rarity: 'LEGENDARY', createdAt: new Date(), legendaryVisibleAt: new Date(Date.now() + 12 * H) };
  for (const p of POTS) await make(p.id, `Quilted Potholder ${String(p.id.slice(7)).padStart(2, '0')}`, { category: p.category, condition: p.condition, price: p.price, saleId: p.saleId, ...(p.held ? held : { createdAt: new Date(Date.now() - (24 + p.price / 10) * H) }) });
  await make('qa-clamp', 'Steel Bar Clamp'); await make('qa-shade', 'Linen Lampshade'); await make('qa-lamps', 'Pair of Oil Lamps'); await make('qa-worklight', 'Workshop Light', { description: 'A clip-on lamp for the bench.' });
  await make('qa-zeph', 'Zephyr Compass', held); await make('qa-zephrose', 'Zephyrine Rose Bowl'); await make('qa-ps', 'Controller for PS4/PS5');

  await step('11.1', 'whole words, and the start of a word when there are none', async () => {
    for (const [role, who] of VIEWERS) {
      const ctx = await context('desk', 'light', role); const page = await ctx.newPage(); const got = {};
      const ask = async (q) => { await open(ctx, `/search?q=${encodeURIComponent(q)}`, { page }); await ready(page); const a = await ids(page); await tab(page, 'items'); const b = await ids(page); got[q] = same(a, b) ? a : { all: a, items: b }; return got[q]; };
      const lamp = await ask('lamp'); if (!role) await shoot(page, 'finder-lamp-items-desk-light', { full: false });
      check('11.1', `${who}: "lamp" finds lamps, by title and description, and neither the clamp nor the lampshade; both tabs agree`, Array.isArray(lamp) && ['qa-lamp', 'qa-lamps', 'qa-worklight'].every((i) => lamp.includes(i)) && !lamp.includes('qa-clamp') && !lamp.includes('qa-shade'), JSON.stringify(lamp));
      const clamp = await ask('clamp'), shade = await ask('lampsh'), up = await ask('LAMP '), ps = await ask('PS5');
      check('11.1', `${who}: "clamp" finds the clamp only`, same([].concat(clamp), ['qa-clamp']), JSON.stringify(clamp));
      check('11.1', `${who}: "lampsh" has no whole word, so it finds the lampshade`, same([].concat(shade), ['qa-shade']), JSON.stringify(shade));
      check('11.1', `${who}: capitals and spaces make no difference; "PS5" is found inside "PS4/PS5"`, JSON.stringify(up) === JSON.stringify(lamp) && same([].concat(ps), ['qa-ps']), `${JSON.stringify(up)} ; ${JSON.stringify(ps)}`);
      const z = await ask('zephyr'); check('11.1', role ? `${who}: "zephyr" finds the early item with that word` : `${who}: "zephyr" finds what starts that way and gives the early item away nowhere`, same([].concat(z), [role ? 'qa-zeph' : 'qa-zephrose']) && (role || !(await page.content()).includes('Zephyr Compass')), JSON.stringify(z));
      await ctx.close();
    }
  });

  for (const [role, who] of VIEWERS) await step('11.2', `totals and counts, ${who}`, async () => {
    const mine = seen(role), N = mine.length; const ctx = await context('desk', 'light', role); const page = await open(ctx, '/search?q=potholder'); await ready(page); const b = await text(page);
    const tabN = Number((b.match(/^items \((\d+)\)$/im) || [])[1]), headN = Number((b.match(/Items\s*\((\d+)\)/) || [])[1]);
    check('11.2', `${who}: the All tab says ${N} items everywhere`, tabN === N && headN === N && new RegExp(`See all ${N} items`).test(b) && !(await ids(page)).some((i) => !mine.find((p) => p.id === i)), `tab ${tabN} ; heading ${headN} ; ${(b.match(/See all[^\n]*/) || [''])[0]} ; ${(await ids(page)).length} cards`);
    await page.getByRole('button', { name: /^See all \d+ items$/ }).scrollIntoViewIfNeeded(); await pix(page, `finder-see-all-${role || 'signed-out'}-desk-light`);
    await page.getByRole('button', { name: /^See all \d+ items$/ }).click(); await settle(page, 700); await ready(page);
    const s1 = await showing(page); const got = [...(await ids(page))]; check('11.2', `${who}: "See all" opens the Items tab from its first item`, /tab=items/.test(page.url()) && s1.join() === `1,20,${N}`, `${page.url().replace(L.BASE, '')} ; ${s1}`, await shoot(page, `finder-items-${role || 'signed-out'}-desk-light`, { full: false }));
    const pages = Math.ceil(N / 20); for (let n = 2; n <= pages; n++) { await page.getByRole('button', { name: `Page ${n}`, exact: true }).click(); await settle(page, 700); await ready(page); got.push(...(await ids(page))); }
    check('11.2', `${who}: the pages together hold exactly those ${N}, none twice`, same(got, mine.map((p) => p.id)), `${got.length} shown, ${new Set(got).size} different`);
    // What a tick finds is the number beside it.
    await open(ctx, '/search?q=potholder&tab=items', { page }); await ready(page); const side = page.locator('aside[aria-label="Search filters"]'); const wrong = [], right = [];
    const rows = await side.locator('label').evaluateAll((l) => l.map((x) => x.innerText.trim().split(/\n+/)).filter((x) => x.length === 2).map(([a, n]) => [a, Number(n)]));
    for (const [name, n] of rows) {
      const cond = /^(New|Used|Refurbished|For parts|Parts)/i.test(name); const truth = cond ? mine.filter((p) => ({ NEW: /^New/, GOOD: /^Used/, USED: /^Used/, POOR: /parts|repair/i })[p.condition].test(name)).length : mine.filter((p) => covers(name, p.category)).length;
      if (n !== truth) wrong.push(`${name} says ${n}, there are ${truth}`); if (!n && !cond) continue;
      const box = side.locator('label').filter({ hasText: name }).first().locator('input'); await box.click(); await settle(page, 600); await ready(page); const t = n ? (await showing(page))[2] : /couldn't find/.test(await text(page)) ? 0 : -1; right.push(`${name} ${n}/${t}`); if (t !== n) wrong.push(`${name} says ${n}, a tick finds ${t}`);
      await box.click(); await settle(page, 500); await ready(page);
    }
    check('11.2', `${who}: every number beside a filter is what a tick finds`, rows.length >= 15 && !wrong.length, `${wrong.join(' ; ') || 'all right'} ; ${right.join(', ')}`);
    // Two filters at once: category and condition together with a price.
    await open(ctx, '/search?q=potholder&tab=items&category=collectibles&priceMax=3000', { page }); await ready(page); const both = mine.filter((p) => covers('collectibles', p.category) && p.price <= 30).map((p) => p.id); const have = await ids(page);
    const cnt = await side.locator('label').evaluateAll((l) => Object.fromEntries(l.map((x) => x.innerText.trim().split(/\n+/)).filter((x) => x.length === 2))); const cheap = mine.filter((p) => p.price <= 30);
    check('11.2', `${who}: with a category and a price the list, the total and the other counts fit`, same(have, both) && Number(cnt.Art) === cheap.filter((p) => covers('art', p.category)).length && Number(cnt.Collectibles) === both.length, `${have.length} of ${both.length} ; ${JSON.stringify(cnt)}`);
    // Kitchen, chosen on the All tab, which the Items tab has no row of its own for.
    await open(ctx, '/search?q=potholder', { page }); await ready(page); await page.locator('#category-select').selectOption('Kitchen'); await settle(page, 800); await ready(page); const k = mine.filter((p) => covers('Kitchen', p.category)); const kb = await text(page); const kAll = Number((kb.match(/Items\s*\((\d+)\)/) || [])[1]); await tab(page, 'items'); const kItems = (await showing(page))[2];
    check('11.2', `${who}: Kitchen on the All tab and on the Items tab find the same ${k.length}, with "Kitchen & Dining" and without "Kitchenware"`, kAll === k.length && kItems === k.length && (await side.locator('label').filter({ hasText: /^Kitchen/ }).locator('input').isChecked()), `All ${kAll} ; Items ${kItems}`);
    // Sales tab: every sale with a matching item that is not over.
    await open(ctx, '/search?q=potholder&tab=sales', { page }); await ready(page); const sales = await page.locator('main a[href^="/sales/"]').evaluateAll((a) => [...new Set(a.map((x) => x.getAttribute('href').split('/')[2]))]); check('11.2', `${who}: the Sales tab lists the sales that hold them`, same(sales, [S.main, S.simple, S.line]), sales.join(', '));
    await ctx.close();
  });

  for (const [role, who] of VIEWERS) await step('11.3', `Ending Soon, ${who}`, async () => {
    const live = seen(role).filter((p) => p.saleId !== S.over), end = { [S.simple]: 1, [S.line]: 2, [S.main]: 3 }; const ctx = await context('desk', 'light', role); const page = await open(ctx, '/search?q=potholder'); await ready(page);
    const sel = page.locator('select:has(option[value="ending_soon"])').first(); await sel.selectOption('ending_soon'); await settle(page, 900); await ready(page); const n = Number(((await text(page)).match(/Items\s*\((\d+)\)/) || [])[1]);
    const order = async () => (await ids(page)).map((i) => end[POTS.find((p) => p.id === i)?.saleId] || 99); const sorted = (a) => a.every((x, i) => !i || a[i - 1] <= x); const o1 = await order();
    const firstSale = await page.locator('main a[href^="/sales/"]').first().getAttribute('href').catch(() => '');
    check('11.3', `${who}: All tab, items of a sale that is over are left out and the soonest come first`, n === live.length && sorted(o1) && o1.length > 0 && firstSale.includes(S.simple), `${n} of ${live.length} ; ${o1.join('')} ; first sale ${firstSale}`);
    await tab(page, 'items'); const s = await showing(page), o2 = await order(); const chip = page.getByRole('button', { name: 'Remove the filter Ending Soon' });
    check('11.3', `${who}: the Items tab keeps it, with the same total and the same order`, s[2] === live.length && sorted(o2) && o2.length === 20 && (await chip.count()) === 1, `${s} ; ${o2.join('')} ; sort box ${await page.locator('#item-sort').inputValue()}`, await shoot(page, `finder-ending-soon-${role || 'signed-out'}-desk-light`, { full: false }));
    await chip.click(); await settle(page, 900); await ready(page); check('11.3', `${who}: taking the filter off brings the others back`, (await showing(page))[2] === seen(role).length && !(await chip.count()), `${await showing(page)} ; ${page.url().replace(L.BASE, '')}`); await ctx.close();
  });

  for (const [role, who] of VIEWERS) await step('11.4', `category pages, ${who}`, async () => {
    const ctx = await context('desk', 'light', role); await ctx.request.post(`${L.BASE}/api/revalidate?secret=${process.env.REVALIDATE_SECRET}`, { data: { paths: ['/categories', '/categories/kitchen'] } });
    const page = await open(ctx, '/categories'); const card = page.locator('main a[href^="/categories/"]').filter({ hasText: /^\W*Tins/ }).first(); const label = (await card.innerText()).replace(/\n+/g, ' '), href = await card.getAttribute('href');
    const pub = POTS.filter((p) => !p.held && /:Tins$/.test(p.category)), mine = seen(role).filter((p) => /:Tins$/.test(p.category)); if (!role) await shoot(page, 'finder-categories-desk-light', { full: false });
    check('11.4', `${who}: one Tins card counts both stored categories`, new RegExp(`Tins ${pub.length} items`).test(label) && /also=/.test(href), `${label} ; ${href} ; public ${pub.length}`);
    await card.click(); await page.waitForURL(/\/categories\/.+/); await settle(page, 900); await ready(page); const all = async () => { for (let i = 0; i < 6 && (await page.getByRole('button', { name: 'Show more items' }).count()); i++) { await page.getByRole('button', { name: 'Show more items' }).click(); await settle(page, 600); } return ids(page); };
    const says = Number(((await text(page)).match(/(\d+) items? available/) || [])[1]); const got = await all();
    check('11.4', `${who}: its page lists exactly those`, says === mine.length && same(got, mine.map((p) => p.id)), `says ${says} ; lists ${got.length} ; there are ${mine.length} ; ${page.url().replace(L.BASE, '')}`, role ? '' : await shoot(page, 'finder-tins-desk-light', { full: false }));
    await page.reload(); await settle(page, 900); await ready(page); check('11.4', `${who}: the same after a reload`, same(await all(), mine.map((p) => p.id)), `${(await ids(page)).length}`);
    await open(ctx, '/categories/kitchen', { page }); await ready(page); const k = seen(role).filter((p) => covers('kitchen', p.category)); const kn = Number(((await text(page)).match(/(\d+) items? available/) || [])[1]); const kg = await all();
    check('11.4', `${who}: Kitchen covers "Kitchen:Tins" and "Kitchen & Dining", not "Kitchenware"`, kn === k.length && same(kg, k.map((p) => p.id)), `says ${kn} ; lists ${kg.length} ; there are ${k.length}`); await ctx.close();
  });

  for (const [role, who] of VIEWERS) await step('11.5', `home page search, ${who}`, async () => {
    const N = seen(role).length; const ctx = await context('desk', 'light', role); const page = await open(ctx, '/?q=potholder'); await page.waitForFunction(() => /\d results for/.test(document.body.innerText), null, { timeout: 9000 }).catch(() => {}); const b = await text(page);
    check('11.5', `${who}: the home page counts all of them and leads to the rest`, new RegExp(`${N + 3}\\+? results for "potholder"`).test(b) && /See all results/.test(b), (b.match(/[^\n]*results for[^\n]*/) || [''])[0]);
    await page.getByRole('link', { name: 'See all results' }).click(); await page.waitForURL(/\/search/); await settle(page, 900); await ready(page); check('11.5', `${who}: the search page has the same number`, new RegExp(`Items\\s*\\(${N}\\)`).test(await text(page)), page.url().replace(L.BASE, '')); await ctx.close();
  });

  await step('11.6', 'on a phone and in the dark', async () => {
    for (const [view, theme] of CONFIGS.slice(1)) {
      const ctx = await context(view, theme, 'payer'); const page = await open(ctx, '/search?q=potholder'); await ready(page); const see = page.getByRole('button', { name: /^See all \d+ items$/ }); await see.scrollIntoViewIfNeeded(); await pix(page, `finder-see-all-${view}-${theme}`, see); await see.click(); await settle(page, 700); await ready(page);
      const y = await page.evaluate(() => { const g = document.querySelector('[role="list"][aria-label="Search results"]'); return g ? Math.round(g.getBoundingClientRect().top) : null; });
      check('11.6', `"See all" lands at the top of the items (${view} ${theme})`, (await showing(page))[2] === POTS.length && y !== null && y < L.VIEWS[view].height, `list starts at ${y}px`, await shoot(page, `finder-items-${view}-${theme}`, { full: false }));
      await page.getByRole('button', { name: 'Page 2', exact: true }).click(); await settle(page, 700); await ready(page); const y2 = await page.evaluate(() => Math.round(document.querySelector('[role="list"][aria-label="Search results"]').getBoundingClientRect().top)); check('11.6', `a new page of items is read from its top (${view} ${theme})`, (await showing(page))[0] === 21 && y2 > -10 && y2 < L.VIEWS[view].height, `list starts at ${y2}px`);
      await readable(page, '11.6', `results and page numbers are readable (${view} ${theme})`, 'main'); await ctx.close();
    }
  });
});
