// XP for check-ins, visits and photo stations: the shared daily and monthly budget, own sales, Hunt Pass, rank crossing.
const L = require('../lib.cjs');
const { db, H, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call } = L;
const geo = { geolocation: { latitude: 42.9634, longitude: -85.6681 }, permissions: ['geolocation'] };
const xp = async (r) => (await db.user.findUnique({ where: { id: `qa-${r}` } })).guildXp;
const ledger = async (r) => (await db.pointsTransaction.findMany({ where: { userId: `qa-${r}`, createdAt: { gt: new Date(Date.now() - H) } }, orderBy: { createdAt: 'asc' } })).map((p) => `${p.type}@${p.saleId}:${p.points}`).join(', ');
const visit = async (role, url, view = 'phone', theme = 'light', wait = /Checking you in/) => {
  const ctx = await context(view, theme, role, geo);
  const page = await open(ctx, url);
  await page.waitForFunction((s) => !new RegExp(s).test(document.body.innerText) && !document.querySelector('.animate-spin'), wait.source, { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(700);
  return { ctx, page, body: await text(page) };
};
const checkin = (role, sale, v, th) => visit(role, `/sales/${sale}/checkin`, v, th);
const rid = (n) => `cqarsvp${n}${'0'.repeat(16)}`;
const openLine = (org, sale) => db.smsSendLog.create({ data: { organizerId: org, saleId: sale, message: '[line] open', segments: 0, recipientCount: 0, sentCount: 0, status: 'COMPLETE', createdAt: new Date(Date.now() - 60000) } });

main(async () => {
  for (const r of ['xpviews', 'station', 'rsvp', 'rsvppass', 'xpday', 'xppass', 'xpmonth', 'crosser', 'pro', 'team', 'gm', 'gmfraud', 'simple', 'new']) await step('2-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });
  await openLine('qa-org-pro', 'cqaline000000000000000000');

  await step('2.1', 'two sales pay, the third does not', async () => {
    let r = await checkin('xpday', 'cqaxp10000000000000000000');
    check('2.1', 'sale 1 adds 5 XP', /Checked In!/.test(r.body) && /\+5 XP Earned/.test(r.body) && (await xp('xpday')) === 45, `${await xp('xpday')} | ${r.body.slice(0, 160)}`, await shoot(r.page, 'xp-sale1-phone-light', { full: false }));
    await r.page.reload(); await settle(r.page, 1500);
    check('2.1', 'reload: already checked in, no more XP', /Already Checked In/.test(await text(r.page)) && (await xp('xpday')) === 45, (await text(r.page)).slice(0, 200), await shoot(r.page, 'xp-already-phone-light', { full: false }));
    await r.ctx.close();
    r = await checkin('xpday', 'cqaxp20000000000000000000', 'phone', 'dark');
    check('2.1', 'sale 2 adds 5 XP', /\+5 XP Earned/.test(r.body) && (await xp('xpday')) === 50, `${await xp('xpday')}`, await shoot(r.page, 'xp-sale2-phone-dark', { full: false })); await r.ctx.close();
    r = await checkin('xpday', 'cqaline000000000000000000');
    check('2.1', 'sale 3 adds 0 XP, says why and still joins the line', /Checked In!/.test(r.body) && /already earned XP for turning up at 2 sales today, which is the daily limit\. You can earn more tomorrow/.test(r.body) && /You.re #1 in line/.test(r.body) && (await xp('xpday')) === 50, `${await xp('xpday')} | ${r.body.slice(0, 300)}`, await shoot(r.page, 'xp-sale3-limit-phone-light', { full: false })); await r.ctx.close();
    for (const [v, th] of [['phone', 'dark'], ['desk', 'light'], ['desk', 'dark']]) { r = await checkin('xpday', 'cqaxp30000000000000000000', v, th); await shoot(r.page, `xp-limit-again-${v}-${th}`, { full: false }); if (v === 'phone') check('2.1', 'a fourth sale also adds 0 with the reason', /daily limit/.test(r.body) && (await xp('xpday')) === 50, r.body.slice(0, 200)); await r.ctx.close(); }
    r = await visit('xpday', '/sales/cqaxp40000000000000000000/photo-station');
    check('2.1', 'photo station after the limit: no XP with the reason, sharing still offered', /No XP This Time/.test(r.body) && /daily limit/.test(r.body) && /Share Your Link/.test(r.body) && (await xp('xpday')) === 50, r.body.slice(0, 400), await shoot(r.page, 'photo-station-limit-phone-light', { full: false }));
    await r.ctx.close();
    r = await visit('xpday', '/sales/cqaxp40000000000000000000/photo-station', 'desk', 'dark'); await shoot(r.page, 'photo-station-limit-desk-dark', { full: false }); await r.ctx.close();
    r = await visit('xpday', '/sales/cqaxp40000000000000000000');
    check('2.1', 'looking at a sale page has its own limit, so it still adds 5', (await xp('xpday')) === 55, await ledger('xpday'));
    await r.ctx.close();
  });

  await step('2.1b', 'browsing does not use up the XP for turning up', async () => {
    let r;
    for (const n of [1, 2]) { r = await visit('xpviews', `/sales/cqaxp${n}0000000000000000000`); await r.ctx.close(); }
    check('2.1b', 'two sale pages looked at: 10 XP', (await xp('xpviews')) === 10, await ledger('xpviews'));
    r = await visit('xpviews', '/sales/cqaxp30000000000000000000'); await r.ctx.close();
    check('2.1b', 'a third page adds nothing', (await xp('xpviews')) === 10, await ledger('xpviews'));
    r = await checkin('xpviews', 'cqaxp30000000000000000000');
    check('2.1b', 'checking in at that third sale still pays 5', /\+5 XP Earned/.test(r.body) && (await xp('xpviews')) === 15, `${await xp('xpviews')} | ${r.body.slice(0, 200)}`); await r.ctx.close();
    r = await checkin('xpviews', 'cqaxp40000000000000000000'); await r.ctx.close();
    check('2.1b', 'a second check-in pays too', (await xp('xpviews')) === 20, await ledger('xpviews'));
    r = await checkin('xpviews', 'cqaxp10000000000000000000');
    check('2.1b', 'the third check-in pays 0 with the plain reason', /turning up at 2 sales today/.test(r.body) && (await xp('xpviews')) === 20, r.body.slice(0, 250)); await r.ctx.close();
  });

  await step('2.8', 'RSVP', async () => {
    const paid = async (u) => (await db.pointsTransaction.aggregate({ where: { userId: `qa-${u}`, type: 'RSVP' }, _sum: { points: true } }))._sum.points || 0;
    const ctx = await context('phone', 'light', 'rsvp');
    const page = await open(ctx, '/sales/' + rid(10));
    const go = page.locator('button:visible').filter({ hasText: /📅 Going|You.re going/ }).first();
    const seen = [];
    for (let i = 0; i < 5; i++) { await go.scrollIntoViewIfNeeded(); await go.click(); await settle(page, 500); seen.push(`${(await go.innerText()).replace(/\n/g, ' ')}=${await paid('rsvp')}`); if (i === 0) await shoot(page, 'rsvp-going-phone-light', { full: false }); }
    check('2.8', 'on, off, on, off, on pays 2 XP once', seen.length === 5 && seen.every((x) => /=2$/.test(x)) && /You.re going/.test(seen[4]), seen.join(' ; '));
    const all = [];
    for (let n = 11; n < 24; n++) { const x = await call(page, 'POST', `/sales/${rid(n)}/rsvp`); all.push(`${x.status}:${await paid('rsvp')}`); }
    check('2.8', 'many RSVPs: every one is accepted, XP stops at 20 a month', (await paid('rsvp')) === 20 && all.every((x) => /^200/.test(x)), all.join(' '));
    await ctx.close();
    const p2 = await context('desk', 'light', 'rsvppass'); const q = await open(p2, '/shopper/dashboard'); const some = [];
    for (let n = 10; n < 20; n++) { await call(q, 'POST', `/sales/${rid(n)}/rsvp`); some.push(await paid('rsvppass')); }
    check('2.8', 'with Hunt Pass 3 XP each, still 20 a month', some[0] === 3 && some[6] === 20 && some[9] === 20, some.join(' '));
    // Ten at the same moment must not get past the limit.
    await db.pointsTransaction.deleteMany({ where: { userId: 'qa-rsvppass', type: 'RSVP' } }); await db.saleRSVP.deleteMany({ where: { userId: 'qa-rsvppass' } });
    await Promise.all(Array.from({ length: 12 }, (_, i) => call(q, 'POST', `/sales/${rid(10 + i)}/rsvp`)));
    check('2.8', 'twelve RSVPs at the same moment stay at 20', (await paid('rsvppass')) === 20, `${await paid('rsvppass')}`);
    await p2.close();
  });

  await step('2.2', 'page view, check-in and photo station at one sale', async () => {
    let r = await visit('new', '/sales/cqaxp10000000000000000000');
    check('2.2', 'a page view adds 5 XP once', (await xp('new')) === 5, `${await xp('new')} | ${await ledger('new')} | direct: ${JSON.stringify(await call(r.page, 'POST', '/sales/cqaxp10000000000000000000/visit'))} | page: ${r.body.slice(0, 700)}`);
    await r.page.reload(); await settle(r.page, 1000);
    check('2.2', 'viewing it again adds nothing', (await xp('new')) === 5, await ledger('new')); await r.ctx.close();
    r = await checkin('new', 'cqaxp10000000000000000000');
    check('2.2', 'check-in at the same sale adds 5 more', /\+5 XP/.test(r.body) && (await xp('new')) === 10, `${await xp('new')}`); await r.ctx.close();
    const pctx = await context('phone', 'light', 'new', geo), pp = await pctx.newPage(), scans = [];
    pp.on('response', async (q) => { if (/photo-station-scan/.test(q.url()) && q.request().method() === 'POST') { const n = scans.length; scans.push(''); scans[n] = `${q.status()} ${(await q.text().catch(() => '')).slice(0, 160)}`; } });
    await open(pctx, '/sales/cqaxp10000000000000000000/photo-station', { page: pp }); await settle(pp, 2500);
    check('2.2', 'one visit to the photo station sends one scan', scans.length === 1, `${scans.length}: ${scans.join(' || ')}`);
    r = { ctx: pctx, page: pp, body: await text(pp) };
    check('2.2', 'the share button is there and works', /Share Your Link \(\+2 XP per verified click\)/.test(r.body), r.body.slice(0, 400));
    await L.pix(pp, 'photo-station-share-phone-light', 'button:has-text("Share Your Link")');
    await pctx.grantPermissions(['geolocation', 'clipboard-read', 'clipboard-write']);
    await pp.getByRole('button', { name: /Share Your Link/ }).click().catch(() => {}); await pp.waitForTimeout(600);
    check('2.2', 'after sharing the button says Shared', /✓ Shared/.test(await text(pp)), (await text(pp)).match(/[^\n]*(Shared|copied|Failed)[^\n]*/g)?.join(' / ') || 'nothing');
    check('2.2', 'photo station adds 5 with the right number on screen', /You Earned 5 XP!/.test(r.body) && (await xp('new')) === 15, `${await xp('new')} | ${r.body.slice(0, 300)}`, await shoot(r.page, 'photo-station-earned-phone-light', { full: false }));
    await r.page.reload(); await settle(r.page, 1500);
    check('2.2', 'photo station again: already scanned', /Already Scanned/.test(await text(r.page)) && (await xp('new')) === 15, (await text(r.page)).slice(0, 200)); await r.ctx.close();
    r = await visit('new', '/sales/cqaxp10000000000000000000/photo-station', 'phone', 'dark'); await shoot(r.page, 'photo-station-scanned-phone-dark', { full: false }); await r.ctx.close();
    const far = await context('phone', 'light', 'new', { geolocation: { latitude: 41.0, longitude: -85.0 }, permissions: ['geolocation'] });
    const p = await open(far, '/sales/cqaxp20000000000000000000/checkin'); await p.waitForTimeout(1500);
    check('2.2', 'check-in from far away is refused with a reason', /Check In Failed/.test(await text(p)) && /at the sale location/.test(await text(p)) && (await xp('new')) === 15, (await text(p)).slice(0, 300), await shoot(p, 'checkin-far-phone-light', { full: false }));
    await far.close();
  });

  await step('2.2b', 'photo station colours', async () => {
    const r = await visit('station', '/sales/cqaxp20000000000000000000/photo-station', 'phone', 'dark');
    check('2.2b', 'dark theme: earned 5', /You Earned 5 XP!/.test(r.body), r.body.slice(0, 200), await shoot(r.page, 'photo-station-earned-phone-dark', { full: false }));
    await L.readable(r.page, '2.2b', 'photo station is readable (phone dark)', '.max-w-md', [/Back to Sale/, /Share Your Link/]); await r.ctx.close();
    const q = await visit('station', '/sales/cqaxp30000000000000000000/photo-station', 'desk', 'light');
    await shoot(q.page, 'photo-station-earned-desk-light', { full: false });
    await L.readable(q.page, '2.2b', 'photo station is readable (desk light)', '.max-w-md', [/Back to Sale/, /Share Your Link/]); await q.ctx.close();
  });

  await step('2.6', 'photo station with location refused', async () => {
    const ctx = await context('phone', 'light', 'simple', { permissions: [] }); const p = await open(ctx, '/sales/cqaline000000000000000000/photo-station'); await settle(p, 1500);
    check('2.6', 'says location is needed', /Location Access Required/.test(await text(p)), (await text(p)).slice(0, 250), await shoot(p, 'photo-station-no-location-phone-light', { full: false }));
    await ctx.grantPermissions(['geolocation']); await ctx.setGeolocation(geo.geolocation);
    await p.getByRole('button', { name: 'Allow Location' }).click(); await settle(p, 6000);
    check('2.6', 'Allow Location then scans', !(await p.locator('.animate-spin').count()) && /You Earned 5 XP!/.test(await text(p)), `spinner ${await p.locator('.animate-spin').count()} | ${(await text(p)).slice(0, 250)}`); await ctx.close();
  });

  await step('2.3', 'own sale and team member', async () => {
    let r = await checkin('pro', 'cqaline000000000000000000');
    check('2.3', 'no place in the line for the organizer', !/in line/.test(r.body) && !(await db.lineEntry.count({ where: { userId: 'qa-pro' } })), r.body.slice(0, 160));
    check('2.3', 'organizer at the own sale: 0 XP with the reason', /You run this sale, so it does not earn you XP/.test(r.body) && (await xp('pro')) === 0, r.body.slice(0, 250), await shoot(r.page, 'checkin-own-sale-phone-light', { full: false }));
    await r.page.reload(); await settle(r.page, 1500);
    check('2.3', 'scanning again does not promise XP tomorrow', !/earn more XP/.test(await text(r.page)) && /You run this sale/.test(await text(r.page)), (await text(r.page)).slice(0, 200)); await r.ctx.close();
    r = await checkin('team', 'cqaline000000000000000000', 'phone', 'dark');
    check('2.3', 'workspace team member: 0 XP with the reason', /You run this sale, so it does not earn you XP/.test(r.body) && (await xp('team')) === 0, r.body.slice(0, 250), await shoot(r.page, 'checkin-team-phone-dark', { full: false })); await r.ctx.close();
    r = await visit('team', '/sales/cqaline000000000000000000/photo-station');
    check('2.3', 'team member at the photo station: no XP with the reason', /No XP This Time/.test(r.body) && /You run this sale/.test(r.body) && (await xp('team')) === 0, r.body.slice(0, 300), await shoot(r.page, 'photo-station-team-phone-light', { full: false })); await r.ctx.close();
    r = await visit('pro', '/sales/cqaline000000000000000000');
    check('2.3', "looking at the own sale's page adds nothing", (await xp('pro')) === 0, await ledger('pro')); await r.ctx.close();
    r = await checkin('team', 'cqaxp10000000000000000000');
    check('2.3', "the team member still earns at someone else's sale", /\+5 XP/.test(r.body) && (await xp('team')) === 5, `${await xp('team')}`); await r.ctx.close();
  });

  await step('2.4', 'monthly limit', async () => {
    let r = await checkin('xpmonth', 'cqaxp10000000000000000000');
    check('2.4', '100 XP this month: 0 XP with the monthly reason', /You reached this month's limit of 100 XP/.test(r.body) && (await xp('xpmonth')) === 140, r.body.slice(0, 300), await shoot(r.page, 'xp-month-limit-phone-light', { full: false })); await r.page.reload(); await settle(r.page, 1500);
    check('2.4', 'scanning again gives the monthly reason again', !/tomorrow to earn more XP/.test(await text(r.page)) && /You reached this month's limit of 100 XP/.test(await text(r.page)), (await text(r.page)).slice(0, 260), await shoot(r.page, 'xp-month-again-phone-light', { full: false }));
    await r.ctx.close();
    r = await visit('xpmonth', '/sales/cqaxp10000000000000000000/photo-station');
    check('2.4', 'photo station gives the same monthly reason', /this month's limit of 100 XP/.test(r.body), r.body.slice(0, 300), await shoot(r.page, 'photo-station-month-phone-light', { full: false })); await r.ctx.close();
  });

  await step('2.5', 'Hunt Pass and Grandmaster multiplier, partial month', async () => {
    let r = await checkin('xppass', 'cqaxp10000000000000000000');
    check('2.5', 'paying Hunt Pass: 8 XP (5 x 1.5 rounded, as the primer says)', /\+8 XP/.test(r.body) && (await xp('xppass')) === 48, `${await xp('xppass')}`, await shoot(r.page, 'xp-huntpass-phone-light', { full: false })); await r.ctx.close();
    await db.pointsTransaction.create({ data: { userId: 'qa-xppass', type: 'VISIT', points: 89, description: 'earlier this month', createdAt: new Date(Date.now() - 26 * H) } });
    r = await checkin('xppass', 'cqaxp20000000000000000000');
    check('2.5', '97 of 100 used: the last check-in gives only the 3 left', /\+3 XP/.test(r.body) && (await xp('xppass')) === 51, `${await xp('xppass')} | ${r.body.slice(0, 200)}`); await r.ctx.close();
    r = await checkin('gm', 'cqaxp10000000000000000000');
    check('2.5', 'Grandmaster without a subscription also gets 8', /\+8 XP/.test(r.body) && (await xp('gm')) === 12508, `${await xp('gm')}`); await r.ctx.close();
    r = await checkin('gmfraud', 'cqaxp10000000000000000000');
    check('2.5', 'fraud-flagged account gets no XP and no crash', (await xp('gmfraud')) === 12600 && /Checked In|We could not add XP/.test(r.body), r.body.slice(0, 250), await shoot(r.page, 'xp-flagged-phone-light', { full: false })); await r.ctx.close();
  });

  await step('2.6', 'crossing 12,000 XP', async () => {
    const r = await checkin('crosser', 'cqaxp10000000000000000000');
    const u = await db.user.findUnique({ where: { id: 'qa-crosser' } });
    check('2.6', '11,997 + 5 makes Grandmaster', /Rank up/i.test(r.body) && u.explorerRank === 'GRANDMASTER' && u.guildXp === 12002, `${u.explorerRank} ${u.guildXp} | ${r.body.slice(0, 300)}`, await shoot(r.page, 'rank-up-phone-light', { full: false }));
    check('2.6', 'no paid pass or expiry was written', u.huntPassActive === false && !u.huntPassExpiry && !u.huntPassBillingProcessor, JSON.stringify([u.huntPassActive, u.huntPassExpiry, u.huntPassBillingProcessor]));
    await settle(r.page, 1500);
    const notes = await db.notification.findMany({ where: { userId: 'qa-crosser' } });
    check('2.6', 'one notice about the rank that mentions the included Hunt Pass', notes.filter((n) => /Grandmaster/i.test(n.title + n.body)).length === 1, notes.map((n) => `${n.type}: ${n.title} / ${n.body}`).join('\n'));
    await open(r.ctx, '/shopper/hunt-pass', { page: r.page });
    check('2.6', 'Hunt Pass page: included, nothing to buy', /Included with Grandmaster/.test(await text(r.page)) && !(await r.page.getByRole('button', { name: /Upgrade to Hunt Pass/ }).count()), '', await shoot(r.page, 'crosser-hunt-pass-phone-light'));
    await open(r.ctx, '/notifications', { page: r.page }); await shoot(r.page, 'crosser-notifications-phone-light');
    // Spending XP below the threshold must not take the rank or the pass away.
    await db.user.update({ where: { id: 'qa-crosser' }, data: { guildXp: 400 } });
    await open(r.ctx, '/shopper/ranks', { page: r.page });
    check('2.6', 'after spending XP the rank page still says Grandmaster', /Grandmaster/i.test(await text(r.page)), (await text(r.page)).slice(0, 700), await shoot(r.page, 'crosser-spent-ranks-phone-light'));
    await r.ctx.close();
  });

  await step('2.7', 'guild primer numbers', async () => {
    for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, 'new');
      const page = await open(ctx, '/shopper/guild-primer');
      const b = await text(page);
      check('2.7', `primer states the limits (${view} ${theme})`, /earns XP at 2 sales a day/.test(b) && /together earn up to 100 XP a month/.test(b) && /Max 20 XP\/month: 10 RSVPs, or 7 with Hunt Pass/.test(b), (b.match(/[^\n]*(2 sales a day|100 XP a month|RSVPs)[^\n]*/g) || ['']).join(' / '), await shoot(page, `guild-primer-${view}-${theme}`));
      await L.pix(page, `primer-table-${view}-${theme}`, 'table >> nth=0'); await L.pix(page, `primer-table2-${view}-${theme}`, 'td:has-text("RSVP to a sale")');
      await L.readable(page, '2.7', `primer tables are readable (${view} ${theme})`, 'table', [/⭐ Hunt Pass/]);
      const cut = await page.evaluate(() => [...document.querySelectorAll('table')].map((t) => { let b = t.parentElement; while (b && b !== document.body && getComputedStyle(b).overflowX === 'visible') b = b.parentElement; const r = t.getBoundingClientRect(), w = b.getBoundingClientRect(); return { over: Math.round(r.right - Math.min(w.right, innerWidth)), scroll: getComputedStyle(b).overflowX }; }).filter((x) => x.over > 1));
      check('2.7', `primer tables fit the screen (${view} ${theme})`, !cut.length, JSON.stringify(cut) || 'all fit');
      if (view === 'desk' && theme === 'light') console.log('PRIMER\n' + (await page.locator('tr').allInnerTexts()).join('\n'));
      await ctx.close();
    }
    const ctx = await context('phone', 'light');
    const page = await open(ctx, '/guides/earn-xp-for-free'); await shoot(page, 'guide-earn-xp-phone-light');
    await open(ctx, '/guides/line-queue', { page }); await shoot(page, 'guide-line-queue-phone-light');
    await open(ctx, '/guides/hunt-pass', { page }); await shoot(page, 'guide-hunt-pass-phone-light');
    await open(ctx, '/guides/rare-finds-and-early-access', { page }); await shoot(page, 'guide-rare-finds-phone-light');
    await ctx.close();
  });
});
