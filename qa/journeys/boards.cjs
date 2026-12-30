// Boards without flagged, suspended or deleted accounts; notices that stay away; texts that used to be too faint.
const { execFileSync } = require('child_process');
const path = require('path');
const L = require('../lib.cjs');
const { db, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call, pix, readable } = L;
const BAD = /Flora|Sully|Delia/, BADXP = [21002, 21003, 21004, 9002, 9003, 9004, 32, 33, 34];

main(async () => {
  for (const r of ['new', 'gm', 'gmpay', 'gmfraud', 'gmtrial', 'pro', 'payer']) await step('8-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });

  await step('8.1', 'boards', async () => {
    const ctx = await context('desk', 'light', 'gm'); const page = await open(ctx, '/shopper/league');
    for (const [what, url] of [['shoppers', '/leaderboard/shoppers'], ['weekend streak', '/streaks/leaderboard'], ['Hall of Fame and season', '/guild/hall-of-fame'], ["Collector's League", '/loyalty/collector-league']]) {
      const a = await call(page, 'GET', url); const s = JSON.stringify(a.data);
      const nums = [...s.matchAll(/"(?:score|guildXp|seasonXp|totalGuildXp|currentStreak)":(\d+)/g)].map((m) => Number(m[1]));
      check('8.1', `${what}: the good member is listed, the flagged, suspended and deleted ones are not`, a.status === 200 && /Bonnie B\./.test(s) && !BAD.test(s) && !nums.some((n) => BADXP.includes(n)), s.slice(0, 500));
      if (/hall/.test(url)) check('8.1', 'both Hall of Fame lists', /Bonnie/.test(JSON.stringify(a.data.allTimeGrandmasters)) && /Bonnie/.test(JSON.stringify(a.data.seasonalTop100)) && !BAD.test(s), `${a.data.allTimeGrandmasters.length} Grandmasters, ${a.data.seasonalTop100.length} this season`);
    }
    const sc = await call(page, 'GET', '/leaderboard/scouts'); check('8.1', 'scout list (recorded)', null, JSON.stringify(sc.data).slice(0, 300));
    await fetch(`${L.BASE}/api/revalidate?secret=${process.env.REVALIDATE_SECRET}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: ['/leaderboard'] }) });
    for (const [view, theme] of CONFIGS) for (const p of ['/leaderboard', '/shopper/hall-of-fame', '/shopper/league']) {
      const c = view === 'desk' && theme === 'light' ? ctx : await context(view, theme, 'gm'); const q = await open(c, p); const b = await text(q);
      if (view === 'desk' && theme === 'light') check('8.1', `${p} on screen`, /Bonnie/.test(b) && !BAD.test(b), b.slice(0, 500));
      const cut = await q.evaluate(() => [...document.querySelectorAll('table')].map((t) => { let x = t.parentElement; while (x && x !== document.body && getComputedStyle(x).overflowX === 'visible') x = x.parentElement; return { over: Math.round(t.getBoundingClientRect().right - Math.min(x.getBoundingClientRect().right, innerWidth)), how: getComputedStyle(x).overflowX }; }).filter((x) => x.over > 1));
      check('8.1', `${p} table fits or scrolls (${view} ${theme})`, !cut.some((x) => /hidden|clip/.test(x.how)), JSON.stringify(cut), await shoot(q, `board-${p.split('/').pop()}-${view}-${theme}`, { full: false }));
      if (c !== ctx) await c.close(); else await q.close();
    }
    await ctx.close();
  });

  await step('8.2', 'the "your rank includes it" notice', async () => {
    const run = () => execFileSync('npx', ['tsx', path.resolve('qa/notices.ts')], { cwd: path.resolve('packages/backend'), env: { ...process.env, NODE_ENV: 'development' }, encoding: 'utf8', timeout: 90000 });
    run();
    const ctx = await context('phone', 'light', 'gmpay'); const page = await open(ctx, '/notifications');
    const has = async () => /Hunt Pass is included with your rank/.test(await text(page));
    check('8.2', 'a Grandmaster who pays is told once', await has(), (await text(page)).slice(0, 500), await shoot(page, 'notice-included-phone-light', { full: false }));
    await page.getByRole('button', { name: 'Delete notification' }).first().click(); await settle(page, 900);
    check('8.2', 'deleting it takes it away', !(await has()));
    run(); await page.reload(); await settle(page, 1200);
    check('8.2', 'the next daily run does not bring it back', !(await has()), JSON.stringify(await db.notification.findMany({ where: { userId: 'qa-gmpay' }, select: { type: true, channel: true, read: true } })));
    const n = await call(page, 'GET', '/notifications/unread-count').catch(() => null); check('8.2', 'unread badge (recorded)', null, JSON.stringify(n));
    await ctx.close();
  });
  await step('8.3', 'dismissed offers', async () => {
    const ctx = await context('phone', 'dark', 'new'); const page = await open(ctx, '/shopper/loot-legend');
    await shoot(page, 'loot-legend-new-phone-dark', { full: false });
    const x = page.getByRole('button', { name: 'Dismiss' }).first(); const there = await x.count(); if (there) await x.click(); await page.waitForTimeout(300);
    const gone = !/Try Hunt Pass FREE/.test(await text(page)); await page.reload(); await settle(page, 1200);
    check('8.3', 'Loot Legend trial offer: dismissed, and still gone after a reload', there > 0 && gone && !/Try Hunt Pass FREE/.test(await text(page)), `there ${there} ; gone ${gone}`);
    await ctx.close();
  });

  await step('8.4', 'one story for a flagged Grandmaster', async () => {
    const ctx = await context('desk', 'light', 'gmfraud'); const page = await ctx.newPage(); const wrong = [];
    for (const p of ['/shopper/hunt-pass', '/shopper/dashboard', '/shopper/ranks', '/profile', '/coupons', '/shopper/league', '/shopper/rare-finds', '/shopper/loot-legend', '/shopper/explorer-profile', '/shopper/achievements', '/notifications']) {
      await open(ctx, p, { page }); const lines = (await text(page)).split('\n').filter((l) => /included free|included Hunt Pass|Included with|Hunt Pass Active|right away/i.test(l));
      console.log('FLAGGED', p, lines.join(' / ') || 'nothing about an included pass');
      if (lines.length) wrong.push(`${p}: ${lines.join(' / ')}`);
    }
    check('8.4', 'no page tells them that a pass is included', !wrong.length, wrong.join(' ; ') || 'none');
    await open(ctx, '/shopper/dashboard', { page }); await shoot(page, 'flagged-dashboard-desk-light');
    await open(ctx, '/shopper/ranks', { page }); await shoot(page, 'flagged-ranks-desk-light', { full: false });
    const s = await call(page, 'POST', '/streaks/subscribe-huntpass', { sourceId: 'cnon:card-nonce-ok' });
    check('8.4', 'signing up reaches the card step, as the page offers', s.status === 400 && s.data?.code !== 'HUNT_PASS_INCLUDED', JSON.stringify(s));
    await ctx.close();
  });

  await step('8.5', 'texts that used to be too faint', async () => {
    for (const [view, theme] of CONFIGS) {
      let ctx = await context(view, theme, 'new'); let page = await open(ctx, '/shopper/hunt-pass');
      await page.getByRole('button', { name: 'Upgrade to Hunt Pass' }).first().click(); await page.waitForTimeout(500);
      await page.evaluate(() => { const d = [...document.querySelectorAll('[role="dialog"]:not(#mobile-drawer)')].filter((x) => x.offsetWidth).pop(); d.setAttribute('data-qa', 'modal'); });
      await readable(page, '8.5', `subscribe window is readable (${view} ${theme})`, '[data-qa="modal"]', [/^Upgrade to Hunt Pass$/, /^Hunt Pass Benefits$/, /^Cancel$/, /^Monthly price$/, /^Continue to payment$/]);
      await pix(page, `subscribe-window-${view}-${theme}`);
      await page.getByRole('button', { name: 'Continue to payment' }).click(); await page.waitForTimeout(1500);
      await readable(page, '8.5', `subscribe window, card step (${view} ${theme})`, '[data-qa="modal"]', [/^Back$/]);
      await pix(page, `subscribe-card-step-${view}-${theme}`);
      await ctx.close();
      ctx = await context(view, theme, 'pro'); page = await open(ctx, '/organizer/print-kit/cqaline000000000000000000');
      const faint = await L.contrast(page, 'main, body'); const back = faint.filter((c) => /^← Back$/.test(c.s));
      check('8.5', `print kit Back is readable (${view} ${theme})`, back.length > 0 && back.every((c) => c.ratio >= 4.5), JSON.stringify(back));
      const other = faint.filter((c) => !c.off && c.ratio < c.need - 0.05); check('8.5', `print kit is readable (${view} ${theme})`, !other.length, other.slice(0, 12).map((c) => `${c.ratio} "${c.s}" [${c.cls}]`).join(' | ') || 'none');
      await pix(page, `print-kit-${view}-${theme}`);
      await open(ctx, '/organizer/edit-item/qa-lot-old', { page });
      for (const b of await page.locator('main button[aria-expanded="false"], form button[aria-expanded="false"]').all()) await b.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(500);
      await readable(page, '8.5', `edit item form is readable (${view} ${theme})`, 'form, main', []);
      for (const [n, t] of [['ids', 'FCC ID'], ['cost', 'Cost Basis'], ['shipping', 'Local pickup only']]) await pix(page, `edit-item-${n}-${view}-${theme}`, page.locator('label').filter({ hasText: t }).first());
      await ctx.close();
    }
  });

  await step('8.7', 'rank card on the dashboard', async () => {
    for (const role of ['gm', 'new']) for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, role); const page = await open(ctx, '/shopper/dashboard');
      const res = await page.evaluate(() => {
        const nums = (c) => (c.match(/[\d.]+/g) || []).map(Number), lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const link = [...document.querySelectorAll('a')].find((a) => /See all perks/.test(a.innerText)); let card = link; while (card && !/gradient/.test(getComputedStyle(card).backgroundImage)) card = card.parentElement;
        if (!card) return null; const under = getComputedStyle(document.body).backgroundColor;
        const stops = [...getComputedStyle(card).backgroundImage.matchAll(/rgba?\([^)]*\)/g)].map((m) => nums(m[0])).filter((c) => c.length < 4 || c[3] > 0.95); if (!stops.length) return { note: 'see-through card' };
        return [...card.querySelectorAll('p,span,a')].filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && !e.closest('[class*="bg-red"],[class*="bg-blue"]')).map((e) => { const f = nums(getComputedStyle(e).color); return { s: e.innerText.slice(0, 40), ratio: Math.min(...stops.map((b) => { const [x, y] = [lum(f), lum(b)].sort((p, q) => q - p); return Math.round((x + 0.05) / (y + 0.05) * 100) / 100; })) }; });
      });
      const faint = Array.isArray(res) ? res.filter((r) => r.ratio < 4.45) : [];
      check('8.7', `rank card of ${role} is readable (${view} ${theme})`, !faint.length, JSON.stringify(faint.length ? faint : res).slice(0, 700)); await pix(page, `rank-card-${role}-${view}-${theme}`); await ctx.close();
    }
  });

  await step('8.6', 'hunt pass pages are readable', async () => {
    for (const role of ['new', 'payer', 'gm', 'gmtrial']) for (const [view, theme] of [['desk', 'light'], ['phone', 'dark']]) {
      const ctx = await context(view, theme, role); const page = await open(ctx, '/shopper/hunt-pass');
      await readable(page, '8.6', `Hunt Pass page ${role} (${view} ${theme})`, '.max-w-2xl'); await ctx.close();
    }
  });
});
