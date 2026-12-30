// D. The ordinary paths: sign up, an ordinary sale, ranks, help pages, a deleted sale.
const crypto = require('crypto');
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
L.expected.push(/^500 GET \/api\/geocode\?/); // an outside address look-up, cut off here
const { db, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, states, BASE } = L;
// Sign-ups by a browser that says it is automated are held for review, so this one says it is the ordinary one it stands for.
const UA = { desk: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36', phone: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36' };
main(async () => {
  for (const [i, [view, theme]] of [['desk', 'light'], ['phone', 'dark']].entries()) {
    const tag = `${view}-${theme}`, email = `qa-signup${i}@example.com`, title = `Larkspur Weekend Sale ${i + 1}`, [d1, d2] = [W.day(17 + i), W.day(18 + i)];
    const ctx = await context(view, theme, undefined, { userAgent: UA[view] }), anon = await context(view, theme);
    const page = await ctx.newPage(); await W.listen(page);
    let id = '';
    await step('D1', `sign up ${tag}`, async () => {
      await open(ctx, '/register', { page });
      const f = (name, v) => page.locator(`[name="${name}"]`).fill(v);
      await f('name', 'Lark Newcomer'); await f('email', email); await f('dateOfBirth', '1980-05-17'); await f('password', L.PASSWORD); await f('confirmPassword', L.PASSWORD);
      await page.locator('select[name="role"]').selectOption('ORGANIZER'); await page.waitForTimeout(300);
      await f('businessName', `Larkspur Sales ${i}`); await f('phone', '269-555-0142'); await f('businessAddress', '9 Larkspur Way, Paw Paw, MI 49079');
      await shoot(page, `D1-sign-up-${tag}`, { full: false });
      const go = page.getByRole('button', { name: 'Register', exact: true });
      await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.innerText.trim() === 'Register' && !b.disabled), null, { timeout: 40000 });
      await page.waitForTimeout(1500); await go.click();
      await page.waitForURL(/\/organizer\/dashboard/, { timeout: 40000 }).catch(() => {}); await settle(page, 1500);
      const u = await db.user.findUnique({ where: { email }, include: { organizer: true } });
      check('D1', `a new organizer signs up and lands on the dashboard ${tag}`, /\/organizer\/dashboard/.test(page.url()) && u?.organizer?.subscriptionTier === 'SIMPLE', `${page.url().replace(BASE, '')} ; ${u?.role} ${u?.organizer?.subscriptionTier} verified ${u?.emailVerified} ; ${(await W.said(page)).slice(-200)}`);
      await shoot(page, `D1-first-dashboard-${tag}`, { full: false });
      // The link of the confirmation e-mail. The database keeps only its fingerprint, so a known one is put in its place.
      const raw = crypto.randomBytes(32).toString('hex'), prefix = (u.emailVerificationToken || '').replace(/[0-9a-f]{64}$/, '');
      await db.user.update({ where: { email }, data: { emailVerificationToken: prefix + crypto.createHash('sha256').update(raw).digest('hex') } });
      await open(ctx, `/verify-email?token=${raw}`, { page }); await page.waitForTimeout(3500);
      check('D1', `the link in the e-mail confirms the address ${tag}`, (await db.user.findUnique({ where: { email } })).emailVerified === true, page.url().replace(BASE, ''));
    });
    await step('D2', `sign out, sign in, ordinary two-day sale ${tag}`, async () => {
      await ctx.clearCookies(); await open(ctx, '/login', { page });
      await page.locator('input[type="email"]').first().fill(email); await page.locator('input[type="password"]').first().fill(L.PASSWORD); await page.locator('form button[type="submit"]').first().click();
      await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 30000 }).catch(() => {}); await settle(page);
      check('D2', `the new organizer signs in ${tag}`, !/login/.test(page.url()), page.url().replace(BASE, ''));
      await open(ctx, '/organizer/create-sale', { page });
      await W.stepOne(page, { type: 'ESTATE', title, description: 'Two days, whole house.' }); await W.next(page); await W.place(page); await W.dates(page, { start: d1, end: d2, opens: '09:00', closes: '15:00' }); await W.next(page);
      await W.addPhotos(page, [W.photo(1), W.photo(2)]); await W.next(page);
      await page.locator('main button').filter({ hasText: /^Furniture$/ }).click(); await W.next(page); await W.publish(page); await W.live(page);
      await shoot(page, `D2-first-sale-live-${tag}`, { full: false });
      const rows = await db.sale.findMany({ where: { title } }); id = rows[0].id; const s = await W.stored(id);
      check('D2', `an ordinary two-day sale is live ${tag}`, rows.length === 1 && s.status === 'PUBLISHED' && s.start === W.iso(d1, '09:00') && s.end === W.iso(d2, '15:00') && s.photos.length === 2, JSON.stringify(s));
      const v = await W.visit(anon, id), box = await W.when(v.page);
      check('D2', `its page shows both days ${tag}`, v.status === 200 && box.includes(W.long(d1)) && box.includes(W.long(d2)) && /9:00 AM/.test(box) && /3:00 PM/.test(box), box);
      await shoot(v.page, `D2-sale-page-${tag}`, { full: false }); await v.page.close();
    });
    await step('D3', `deleted sale ${tag}`, async () => {
      const find = async (p) => { await open(anon, `/search?q=${encodeURIComponent(title)}`, { page: p }); await p.waitForFunction(() => !document.querySelector('main .animate-pulse'), null, { timeout: 12000 }).catch(() => {}); return p.locator(`a[href*="/sales/${id}"]`).count(); };
      const p = await anon.newPage(); const had = await find(p);
      check('D3', `search finds the sale while it is live ${tag}`, had > 0, `${had} links`); await L.pix(p, `D3-search-before-${tag}`);
      if (/PRO/.test(await text(page))) await page.getByRole('button', { name: 'Add your first item' }).first().click().catch(() => {});
      await settle(page, 800); const e = await W.edit(ctx, id, page);
      await e.getByRole('button', { name: 'Delete Sale' }).click(); await e.waitForTimeout(500); await shoot(e, `D3-delete-question-${tag}`, { full: false, health: false });
      await L.popup(e).getByRole('button', { name: /Confirm|Delete/ }).click(); await e.waitForURL(/\/organizer\/sales/, { timeout: 20000 }).catch(() => {}); await settle(e, 1000);
      check('D3', `the organizer's list no longer has it ${tag}`, /organizer\/sales/.test(e.url()) && !(await text(e)).includes(title), e.url().replace(BASE, ''));
      // Asked without following a redirect: since 2026-11-19 a removed sale sends its visitors to the page of its city for good.
      const t0 = Date.now(); let gone; do { gone = await anon.request.get(`${BASE}/sales/${id}`, { maxRedirects: 0 }); if (gone.status() !== 200) break; await p.waitForTimeout(3000); } while (Date.now() - t0 < 90000);
      check('D3', `the deleted sale's page is gone: 404, or for good to its city ${tag}`, gone.status() === 404 || (gone.status() === 301 && /\/city\/paw-paw-mi$/.test(gone.headers().location || '')), `HTTP ${gone.status()} to ${gone.headers().location || 'nowhere'} after ${Math.round((Date.now() - t0) / 1000)}s`);
      const v = await W.visit(anon, id, () => true); const vt = await text(v.page);
      check('D3', `who opens the old link doesn't get to see the sale ${tag}`, !vt.includes(title), `${v.page.url().replace(BASE, '')} HTTP ${v.status} ; ${vt.slice(0, 400).replace(/\n+/g, ' | ')}`); await L.pix(v.page, `D3-deleted-page-${tag}`); await v.page.close();
      const never = await anon.request.get(`${BASE}/sales/cmy9zzzzz0000zzzzzzzzzzzz`, { maxRedirects: 0 }); check('D3', `a sale that never was answers 404 ${tag}`, never.status() === 404, String(never.status()));
      const api = await anon.request.get(`${BASE}/api/sales/${id}`); check('D3', `the data behind it answers 404 too ${tag}`, api.status() === 404, String(api.status()));
      let left = await find(p); for (let k = 0; k < 6 && left; k++) { await p.waitForTimeout(10000); left = await find(p); }
      check('D3', `search no longer finds it ${tag}`, left === 0, `${left} links`); await L.pix(p, `D3-search-after-${tag}`);
    });
    await ctx.close(); await anon.close();
  }

  for (const r of ['spent', 'gmspent', 'plain']) await step('D4', `sign in ${r}`, async () => { const { ctx } = await signIn(r); check('D4', `shopper ${r} signs in`, true); await ctx.close(); });
  for (const [view, theme] of CONFIGS) {
    const tag = `${view}-${theme}`;
    for (const [role, rank, left] of [['spent', 'Ranger', '120'], ['gmspent', 'Grandmaster', '300'], ['plain', 'Initiate', '0']]) await step('D4', `ranks ${role} ${tag}`, async () => {
      const ctx = await context(view, theme, role), page = await open(ctx, '/shopper/ranks'); await page.waitForTimeout(800);
      const card = await page.locator('div.border-l-4', { hasText: 'Your rank' }).locator('h2').allInnerTexts(); const body = await text(page);
      check('D4', `${role} with ${left} XP left is still ${rank} ${tag}`, W.same(card, [rank]) && new RegExp(`\\b${left} XP`).test(body), `${card.join(', ')} ; ${body.match(/Your Guild XP[\s\S]{0,60}/)?.[0].replace(/\n+/g, ' | ')}`);
      const own = (await page.locator('div.border-l-4', { hasText: 'Your rank' }).first().innerText()).replace(/\n+/g, ' | ');
      const locked = await page.locator('div.border-l-4', { hasText: 'Unlock at' }).locator('h2').allInnerTexts();
      check('D4b', `${role}: the card of their own rank and the ranks below don't say they are still to be unlocked ${tag}`, !/Unlock at/.test(own) && W.same(locked, { spent: ['Sage', 'Grandmaster'], gmspent: [], plain: ['Scout', 'Ranger', 'Sage', 'Grandmaster'] }[role]), `own card: ${own.slice(-160)} ; shown as locked: ${locked.join(', ') || 'none'}`);
      if (role !== 'plain') await L.pix(page, `D4b-own-rank-card-${role}-${tag}`, page.locator('div.border-l-4', { hasText: 'Your rank' }).first());
      if (role !== 'plain') await shoot(page, `D4-ranks-${role}-${tag}`, { full: false }); await ctx.close();
    });
    const ctx = await context(view, theme);
    await step('D5', `leaderboard ${tag}`, async () => {
      const page = await open(ctx, '/leaderboard'); const b = await text(page); await shoot(page, `D5-leaderboard-${tag}`, { full: false });
      const scout = await page.getByRole('button', { name: 'Scout Leaderboard' }).evaluate((e) => { const r = e.getBoundingClientRect(); return `${Math.round(r.left)} to ${Math.round(r.right)} of ${innerWidth}`; }); check('D5b', `where the third tab lies ${tag}`, null, scout);
      check('D5', `leaderboard opens and shows the kept ranks ${tag}`, /City Leaderboards/.test(b) && /RANGER/i.test(b) && /GRANDMASTER/i.test(b) && !/undefined|NaN/.test(b), b.slice(0, 500).replace(/\n+/g, ' | ')); await page.close();
    });
    for (const [url, head] of [['/faq', /Frequently Asked Questions/], ['/guide', /Organizer Guide/]]) await step('D6', `${url} ${tag}`, async () => {
      const page = await ctx.newPage(); const r = await page.goto(BASE + url); await settle(page); const b = await text(page); const wide = await L.overflow(page);
      const raw = b.match(/\*\*|\]\(|\[object|undefined|&(amp|quot|#39);/);
      check('D6', `${url} opens, reads clean and fits ${tag}`, r.status() === 200 && head.test(b) && !raw && !wide, `HTTP ${r.status()} ; ${b.length} letters ; raw ${raw?.[0] || 'none'} ; wide ${wide || 'no'}`); await shoot(page, `D6${url.replace('/', '-')}-${tag}`, { full: false });
      if (tag === 'desk-light' && url === '/guide') { // a link in the guide opens its section
        const p2 = await ctx.newPage(); await p2.goto(`${BASE}/guide#adding-items`); await settle(p2); const h = await p2.locator('h2').locator('visible=true').allInnerTexts(); await L.pix(p2, 'D6-guide-link-to-section');
        check('D6', 'a link to /guide#adding-items opens that section', h.some((x) => /Adding Items/i.test(x)) && !h.some((x) => /^Getting Started$/i.test(x)), h.join(' / ')); await p2.close();
      } await page.close();
    });
    if (tag === 'desk-light') await step('D7', 'the guide on hours and visibility', async () => {
      for (const slug of ['schedule-and-visibility', 'retail-mode', 'create-your-first-sale']) { const page = await ctx.newPage(); L.watch?.(page); const r = await page.goto(`${BASE}/guides/${slug}`); await settle(page); console.log('GUIDE', slug, r.status(), (await text(page)).length); if (r.status() === 200) await L.pix(page, `D7-guide-${slug}`); await page.close(); }
    });
    await ctx.close();
  }
});
