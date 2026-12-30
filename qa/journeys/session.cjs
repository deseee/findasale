// What stays of a member's early items when the member is gone: signed out, signed out in another tab, session closed by
// the server, another account in the same browser. Also: nothing loads twice, no "not found" flashes by, and signed-out
// visitors and the page source are as they were.
const L = require('../lib.cjs');
const { db, H, context, open, settle, shoot, check, step, main, text, signIn, pix } = L;
const GOLD = 'Gold Pocket Watch', LAMP = 'Brass Desk Lamp', SALE = '/sales/cqamain000000000000000000';
const PLACES = [
  { n: 'search All tab', u: '/search?q=Pocket+Watch', api: /\/api\/search\?/ },
  { n: 'search Items tab', u: '/search?q=Pocket+Watch&tab=items', api: /\/api\/items\/search\?/ },
  { n: 'item page', u: '/items/qa-draft-gold', api: /\/api\/items\/qa-draft-gold$/ },
  { n: 'sale page', u: SALE, api: /\/api\/sales\/cqamain0+$/ },
  { n: 'category page', u: '/categories/furniture', api: /\/api\/search\/categories\/furniture/ },
  { n: 'Surprise me', u: '/surprise-me', api: /\/api\/search\/random/ },
  { n: 'home page search', u: '/?q=Pocket+Watch', api: /\/api\/search\?/ },
];
const slug = (s) => s.replace(/ /g, '-').toLowerCase();
/** Notes every change of what the page says, frame by frame, also between two pages of one visit. */
const recorder = (ctx) => ctx.addInitScript(([gold]) => {
  const log = (window.__log = []); let last = '';
  const look = () => {
    if (document.body) {
      const t = document.body.innerText || '';
      const now = JSON.stringify({ p: location.pathname, gold: t.includes(gold), gone: (t.match(/Item not found|Sale not found|We couldn't find|No items found|No items in this category|Failed to load|Search failed|Couldn't load results|Search unavailable/) || [''])[0] });
      if (now !== last) { last = now; log.push({ at: Date.now(), ...JSON.parse(now) }); }
    }
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}, [GOLD]);
const logOf = (page) => page.evaluate(() => window.__log.map((x) => ({ ...x })));
const says = async (page) => (await text(page)).includes(GOLD);
const waitGold = async (page, want, ms = 9000) => { await page.waitForFunction(([g, w]) => document.body.innerText.includes(g) === w, [GOLD, want], { timeout: ms }).catch(() => {}); return says(page); };
/** Surprise me picks at random, so the answer is asked for more items by pressing the button. */
const find = async (page, place) => {
  let hit = await waitGold(page, true, place.n === 'Surprise me' ? 2500 : 9000);
  for (let i = 0; i < 5 && !hit && place.n === 'Surprise me'; i++) { await page.getByRole('button', { name: /Surprise me!|Show me more/ }).first().click().catch(() => {}); await settle(page, 300); hit = await says(page); }
  return hit;
};
const watchApi = (page) => { const seen = []; page.on('request', (r) => { if (/\/api\//.test(r.url()) && r.method() === 'GET') seen.push([Date.now(), r.url().replace(L.BASE, '')]); }); return seen; };
const twice = (seen, from, to, re) => { const m = {}; for (const [t, u] of seen) if (t >= from && t <= to && re.test(u)) m[u] = (m[u] || 0) + 1; return m; };
const signOut = async (page) => {
  const out = page.locator('button:visible').filter({ hasText: /^\s*(Logout|Log out|Sign out)\s*$/i }).first();
  for (let i = 0; i < 5 && !(await out.count()); i++) { await page.locator('button[aria-label^="User menu"]:visible').first().click(); await page.waitForTimeout(500); }
  await out.click();
};
const logIn = async (page, who) => {
  await page.locator('input[type="email"]').first().fill(`qa-${who}@example.com`); await page.locator('input[type="password"]').first().fill('Qa-Release-Check-1');
  await page.locator('form button[type="submit"]').first().click(); await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 25000 }); await settle(page, 600);
};
const push = (page, u) => page.evaluate((x) => { window.next.router.push(x); }, u);

main(async () => {
  for (const r of ['payer', 'new', 'gm']) await step('9-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });
  const now = new Date();
  await db.item.update({ where: { id: 'qa-draft-gold' }, data: { draftStatus: 'PUBLISHED', rarity: 'LEGENDARY', createdAt: now, legendaryVisibleAt: new Date(now.getTime() + 12 * H), earlyAccessUntil: null } });
  await db.item.updateMany({ where: { id: 'qa-rare' }, data: { createdAt: new Date(now.getTime() - 24 * H) } });

  // Signed-out visitors first, before any member has been near the pages.
  await step('9.1', 'signed-out visitors and the page source', async () => {
    // The pages were built against an empty database, so they are made anew first, as a few hours do on the real site.
    await fetch(`${L.BASE}/api/revalidate?secret=${process.env.REVALIDATE_SECRET}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: ['/categories/furniture', SALE, '/items/qa-lamp'] }) });
    const srcOf = async (u) => (await fetch(L.BASE + u)).text();
    const src = { sale: await srcOf(SALE), lamp: await srcOf('/items/qa-lamp'), cat: await srcOf('/categories/furniture') };
    check('9.1', 'the page source still holds the public items (sale page, item page, category list) and never the held one', src.sale.includes(LAMP) && src.lamp.includes(LAMP) && src.cat.includes(LAMP) && !Object.values(src).some((s) => s.includes(GOLD) || s.includes('qa-draft-gold')), Object.entries(src).map(([k, s]) => `${k}: ${s.length} bytes, lamp ${s.includes(LAMP)}, watch ${s.includes(GOLD)}`).join(' ; '));
    for (const pl of PLACES) {
      const u = pl.u.replace('Pocket+Watch', 'Lamp').replace('qa-draft-gold', 'qa-lamp'), api = pl.n === 'item page' ? /\/api\/items\/qa-lamp$/ : pl.api;
      const ctx = await context('desk', 'light'); await recorder(ctx); const page = await ctx.newPage(); const seen = watchApi(page); const from = Date.now();
      await open(ctx, u, { page }); await page.waitForTimeout(2000);
      const m = twice(seen, from, Date.now(), api), b = await text(page), log = await logOf(page);
      const ok = pl.n === 'Surprise me' ? (await page.locator('main a[href^="/items/"]').count()) > 0 : b.includes(LAMP);
      check('9.1', `${pl.n}: a signed-out visitor sees the public items, asked for once, without an empty or error message flashing by`, ok && !b.includes(GOLD) && Object.values(m).every((n) => n === 1) && Object.keys(m).length <= 1 && !log.some((x) => x.gone), `asked: ${JSON.stringify(m)} ; ${log.map((x) => `${x.at - from}ms ${x.gone || 'no message'}`).join(' , ')}`);
      await ctx.close();
    }
  });

  await step('9.2', 'signing out on the page and going back to it', async () => {
    await Promise.all(PLACES.map((pl) => step('9.2', pl.n, async () => {
      const ctx = await context('desk', 'light', 'payer'); await recorder(ctx); const page = await ctx.newPage(); const seen = watchApi(page);
      const t0 = Date.now(); await open(ctx, pl.u, { page }); const member = await find(page, pl); const t1 = Date.now();
      const first = twice(seen, t0, Math.min(t1, t0 + 12000), pl.api);
      if (pl.n !== 'Surprise me') check('9.2', `${pl.n}: the member's first look asks the server once`, Object.values(first).every((n) => n === 1) && Object.keys(first).length === 1, JSON.stringify(first));
      const l0 = await logOf(page); check('9.2', `${pl.n}: no "not found" while the member's page loads`, member && !l0.some((x) => x.gone), l0.map((x) => `${x.at - t0}ms ${x.gold ? 'watch' : '-'} ${x.gone}`).join(' , '));
      const t2 = Date.now(); await signOut(page); await page.waitForURL(/login/, { timeout: 15000 }); await page.waitForTimeout(1500);
      const l1 = (await logOf(page)).filter((x) => x.at >= t2); const flash = l1.filter((x) => x.gone && x.p !== '/login');
      check('9.2', `${pl.n}: no "not found" flashes by while signing out`, !flash.length, l1.map((x) => `${x.at - t2}ms ${x.p} ${x.gold ? 'watch' : '-'} ${x.gone}`).join(' , '));
      const t3 = Date.now(); await page.goBack(); await page.waitForTimeout(3500);
      const l2 = (await logOf(page)).filter((x) => x.at >= t3); const again = twice(seen, t3, Date.now(), pl.api);
      const url = page.url().replace(L.BASE, '');
      check('9.2', `${pl.n}: Back after signing out shows nothing of it, not for a moment`, !l2.some((x) => x.gold) && !(await says(page)) && !/login/.test(url), `${url} ; ${l2.map((x) => `${x.at - t3}ms ${x.gold ? 'WATCH' : '-'} ${x.gone}`).join(' , ')}`, l2.some((x) => x.gold) ? await shoot(page, `leak-back-${slug(pl.n)}`, { full: false }) : '');
      check('9.2', `${pl.n}: the signed-out page asks the server once`, Object.values(again).every((n) => n === 1), JSON.stringify(again));
      if (['item page', 'search Items tab', 'category page'].includes(pl.n)) await pix(page, `after-sign-out-${slug(pl.n)}-desk-light`);
      // The next person signs in here, without the page ever being loaded again.
      await push(page, '/login?redirect=' + encodeURIComponent(pl.u)); await page.waitForURL(/login/); await page.waitForTimeout(700);
      const t4 = Date.now(); await logIn(page, 'new'); if (!page.url().endsWith(pl.u)) await push(page, pl.u); await page.waitForTimeout(3000);
      const l3 = (await logOf(page)).filter((x) => x.at >= t4); const asked3 = twice(seen, t4, Date.now(), pl.api);
      check('9.3', `${pl.n}: the next person who signs in does not see it`, !l3.some((x) => x.gold) && !(await says(page)), `${page.url().replace(L.BASE, '')} ; ${l3.map((x) => `${x.at - t4}ms ${x.p} ${x.gold ? 'WATCH' : '-'} ${x.gone}`).join(' , ')} ; asked ${JSON.stringify(asked3)}`);
      await signOut(page); await page.waitForURL(/login/, { timeout: 15000 }); await page.waitForTimeout(700);
      const t5 = Date.now(); await logIn(page, 'gm'); if (!page.url().endsWith(pl.u)) await push(page, pl.u); const back = await find(page, pl); const asked5 = twice(seen, t5, Date.now(), pl.api);
      const l4 = (await logOf(page)).filter((x) => x.at >= t5 && x.p !== '/login');
      check('9.3', `${pl.n}: a Grandmaster who signs in after that sees it, with no "not found" first`, back && !l4.some((x) => x.gone), `${l4.map((x) => `${x.at - t5}ms ${x.gold ? 'watch' : '-'} ${x.gone}`).join(' , ')} ; asked ${JSON.stringify(asked5)}`);
      if (pl.n !== 'Surprise me') check('9.3', `${pl.n}: nothing is asked twice for the new person`, Object.values(asked3).every((n) => n === 1) && Object.values(asked5).every((n) => n === 1), `${JSON.stringify(asked3)} ; ${JSON.stringify(asked5)}`);
      await ctx.close();
    })));
  });
  // signing out closed the shared sessions, so sign in afresh
  for (const r of ['payer', 'gm']) await step('9-setup', `sign in ${r} again`, async () => { const { ctx } = await signIn(r); await ctx.close(); });

  await step('9.4', 'signing out in another tab', async () => {
    const ctx = await context('desk', 'light', 'payer'); await recorder(ctx); const tabs = [];
    for (const pl of PLACES) { const page = await ctx.newPage(); const seen = watchApi(page); await open(ctx, pl.u, { page }); tabs.push({ pl, page, seen, member: await find(page, pl) }); }
    const other = await open(ctx, '/faq'); const t = Date.now(); await signOut(other); await other.waitForURL(/login/, { timeout: 15000 });
    await other.waitForTimeout(3500);
    for (const { pl, page, seen, member } of tabs) {
      await page.bringToFront(); await page.waitForTimeout(900); const l = (await logOf(page)).filter((x) => x.at >= t); const m = twice(seen, t, Date.now(), pl.api);
      check('9.4', `${pl.n}: gone from the open tab without a touch`, member && !(await says(page)), `member saw it ${member} ; ${l.map((x) => `${x.at - t}ms ${x.gold ? 'watch' : '-'} ${x.gone}`).join(' , ')} ; asked ${JSON.stringify(m)}`, await says(page) ? await shoot(page, `leak-tab-${slug(pl.n)}`, { full: false }) : '');
      if (pl.n !== 'Surprise me') check('9.4', `${pl.n}: that tab asks again once`, Object.values(m).every((n) => n === 1), JSON.stringify(m));
      const menu = await page.locator('button[aria-label^="User menu"]:visible').count();
      check('9.4', `${pl.n}: what the header of that tab says (recorded)`, null, menu ? 'still shows the signed-in menu' : 'shows a signed-out header');
      if (['search All tab', 'item page'].includes(pl.n)) await pix(page, `other-tab-signed-out-${slug(pl.n)}-desk-light`);
    }
    // The next press in such a tab must end somewhere sensible.
    const p = tabs[0].page; await p.bringToFront(); await p.locator('button[aria-label^="User menu"]:visible').first().click().catch(() => {}); await p.waitForTimeout(500);
    await push(p, '/shopper/favorites'); await p.waitForTimeout(4000); check('9.4', 'opening a member page in that tab leads to signing in', /\/login/.test(p.url()), p.url().replace(L.BASE, ''), await shoot(p, 'other-tab-member-page-desk-light', { full: false }));
    await ctx.close();
  });

  await step('9.5', 'the server ends the session', async () => {
    for (const pl of PLACES) {
      const { ctx, page } = await signIn('xppass'); await recorder(ctx); await page.close(); const p = await ctx.newPage();
      await open(ctx, pl.u, { page: p }); const member = await find(p, pl);
      await db.user.update({ where: { id: 'qa-xppass' }, data: { tokenVersion: { increment: 1 } } }); await db.refreshToken.updateMany({ where: { userId: 'qa-xppass', revokedAt: null }, data: { revokedAt: new Date(), revokedReason: 'password_change' } });
      const t = Date.now(); await push(p, '/shopper/favorites'); await p.waitForURL(/\/login/, { timeout: 15000 }).catch(() => {}); await settle(p, 800);
      const told = (await text(p)).split('\n').find((l) => /session|sign in again|signed out/i.test(l)) || 'no reason given'; const onLogin = /\/login/.test(p.url());
      if (pl === PLACES[0]) await pix(p, 'session-ended-login-desk-light');
      await p.goBack().catch(() => {}); await p.waitForTimeout(1500); if (!p.url().endsWith(pl.u)) await open(ctx, pl.u, { page: p }); await p.waitForTimeout(2000);
      const l = (await logOf(p)).filter((x) => x.at >= t && x.p !== '/login' && x.p !== '/shopper/favorites');
      check('9.5', `${pl.n}: after the session ended it is not shown`, member && onLogin && !(await says(p)) && !l.some((x) => x.gold && x.at > t + 300), `member saw it ${member} ; sent to sign in ${onLogin} ("${told.slice(0, 90)}") ; ${p.url().replace(L.BASE, '')} ; ${l.map((x) => `${x.at - t}ms ${x.gold ? 'WATCH' : '-'}`).join(' , ')}`);
      await ctx.close();
    }
  });

  await step('9.6', 'a sign-in that has lapsed and is renewed as the page opens', async () => {
    for (const pl of PLACES) {
      // A tab does not renew twice within some seconds, and here the last renewal was a moment ago, so its time is taken out.
      for (const o of L.states.gm.origins) o.localStorage = o.localStorage.filter((x) => x.name !== 'fas_last_refresh');
      const ctx = await context('desk', 'light', 'gm'); await ctx.clearCookies({ name: 'accessToken' }); await recorder(ctx); const page = await ctx.newPage(); const seen = watchApi(page); const t = Date.now();
      await open(ctx, pl.u, { page }); const member = await find(page, pl); const l = await logOf(page);
      check('9.6', `${pl.n}: the member sees the early item`, member, `asked ${JSON.stringify(twice(seen, t, Date.now(), pl.api))}`);
      check('9.6', `${pl.n}: no "not found" before it`, !l.some((x) => x.gone), l.map((x) => `${x.at - t}ms ${x.gold ? 'watch' : '-'} ${x.gone}`).join(' , '));
      L.states.gm = await ctx.storageState(); // the renewal gave a new refresh token
      await ctx.close();
    }
  });
});
