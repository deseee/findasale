// The newest changes together: a rank that was reached is kept, the line of a deleted sale, saved search alerts, XP that is
// nobody else's business, a trail completion that failed once, a category page that lets a held item go, and a one-day sale
// with a photo, a lot and its print kit.
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
const { db, H, BASE, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call, pix, readable, expected } = L;
expected.push(/^500 GET \/api\/geocode\?/); // an outside address look-up, cut off here
const SELL = 'Upgrade to Hunt Pass|Subscribe Now|Subscribe to Hunt Pass|Get Hunt Pass|Activate free trial|Try Hunt Pass|Unlock with Hunt Pass|Start (your )?(free )?trial';
const LINE = 'cqaline000000000000000000', MAIN = 'cqamain000000000000000000';
const short = (page) => page.url().replace(BASE, '');
const geo = { geolocation: { latitude: 42.9634, longitude: -85.6681 }, permissions: ['geolocation'] };
const flat = (s) => String(s).replace(/\s*\n+\s*/g, ' | ');

main(async () => {
  // Reached Grandmaster on XP ever earned while the saved rank is still an older one, and spent nearly all of it.
  const { password } = await db.user.findUnique({ where: { id: 'qa-new' }, select: { password: true } });
  const member = (key, name, x) => db.user.create({ data: { id: `qa-${key}`, email: `qa-${key}@example.com`, name, password, emailVerified: true, emailVerifiedAt: new Date(), ageVerifiedAt: new Date(), referralCode: `QA${key.toUpperCase()}`, createdAt: new Date(Date.now() - 24 * 90 * H), ...x } });
  await member('gmlow', 'Glenda Generous', { explorerRank: 'SAGE', guildXp: 45, lifetimeXpEarned: 12350 });
  await member('rangerlow', 'Ralph Spender', { explorerRank: 'RANGER', guildXp: 60, lifetimeXpEarned: 2600 });
  await member('walker', 'Wanda Walker', {});
  await member('walker2', 'Willis Walker', {});
  for (const r of ['gmlow', 'gmspent', 'rangerlow', 'pro', 'team', 'line1', 'line2', 'line3', 'new', 'payer', 'gm', 'walker', 'walker2']) await step('12-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });

  await step('12.1', 'a rank that was reached is kept', async () => {
    const names = { gmlow: ['Grandmaster', '45', []], gmspent: ['Grandmaster', '3,000', []], rangerlow: ['Ranger', '60', ['Sage', 'Grandmaster']] };
    for (const [role, [rank, left, open_]] of Object.entries(names)) for (const [view, theme] of CONFIGS) {
      const tag = `${view} ${theme}`, ctx = await context(view, theme, role); const page = await open(ctx, '/shopper/ranks'); await page.waitForTimeout(500);
      const cards = page.locator('div.border-l-4'); const own = cards.filter({ hasText: 'Your rank' }); const b = await text(page);
      const head = await own.locator('h2').allInnerTexts(), locked = await cards.filter({ hasText: /Unlock at/ }).locator('h2').allInnerTexts(); const mine = flat(await own.first().innerText());
      check('12.1', `ranks page of a ${rank} with ${left} XP left (${role}): that is their rank, locked is only ${open_.join(' and ') || 'nothing'} (${tag})`, W.same(head, [rank]) && W.same(locked, open_) && new RegExp(`\\b${left} XP`).test(b) && new RegExp(`Current Rank: ${rank}`).test(b) && !/Unlock at|XP to go/.test(mine) && (rank !== 'Grandmaster' || !/XP to go/.test(b)), `own card: ${mine.slice(0, 60)} … ${mine.slice(-80)} ; locked: ${locked.join(', ') || 'none'}`);
      if (role !== 'gmspent') { await shoot(page, `r-ranks-${role}-${view}-${theme}`, { full: false }); await pix(page, `r-ranks-own-card-${role}-${view}-${theme}`, own.first()); }
      if (role !== 'gmspent') for (const u of ['/shopper/dashboard', '/shopper/hunt-pass', '/profile']) {
        await open(ctx, u, { page }); await page.waitForTimeout(500); const t = await text(page);
        const sells = await page.locator('a, button').evaluateAll((e, re) => e.filter((x) => x.offsetParent && new RegExp(re, 'i').test(x.innerText)).map((x) => x.innerText.trim()), SELL);
        if (rank === 'Grandmaster') check('12.1', `${u}: Grandmaster by XP ever earned, pass free, nothing to buy (${tag})`, !sells.length && !/\$4\.99/.test(t) && (u !== '/shopper/hunt-pass' || /Included with Grandmaster/.test(t)) && (u !== '/shopper/dashboard' || /Grandmaster/i.test(t)), `offers ${sells.join(' | ') || 'none'} ; ${(t.match(/[^\n]*(Hunt Pass|Grandmaster|Sage)[^\n]*/gi) || []).slice(0, 8).join(' / ')}`);
        else check('12.1', `${u}: a Ranger who spent their XP is a Ranger (${tag})`, u !== '/shopper/dashboard' || (/Ranger/i.test(t) && !/\bInitiate\b/i.test(t.slice(0, 1500))), (t.match(/[^\n]*(Ranger|Initiate|Scout)[^\n]*/gi) || []).slice(0, 8).join(' / '));
        if (view === 'desk' && theme === 'light' || view === 'phone' && theme === 'dark') await pix(page, `r${u.replace(/\//g, '-')}-${role}-${view}-${theme}`);
      }
      if (role === 'gmlow' && view === 'desk' && theme === 'light') {
        const buy = await call(page, 'POST', '/streaks/subscribe-huntpass', { sourceId: 'cnon:card-nonce-ok' }), trial = await call(page, 'POST', '/users/hunt-pass/trial', {}); const u = await db.user.findUnique({ where: { id: 'qa-gmlow' }, select: { huntPassActive: true, huntPassExpiry: true, guildXp: true } });
        check('12.1', 'the server refuses to charge a member whose rank includes the pass', buy.status === 409 && !u.huntPassActive && u.guildXp === 45, `subscribe ${JSON.stringify(buy).slice(0, 200)} ; trial ${JSON.stringify(trial).slice(0, 200)}`);
        await open(ctx, '/shopper/rare-finds', { page }); const t = await text(page); check('12.1', 'and the pass works: Rare Finds opens', !/Hunt Pass (subscription )?required|Unlock/i.test(t) && /Rare Finds/i.test(t), flat(t.slice(0, 400)));
      }
      await ctx.close();
    }
  });

  await step('12.2', 'the line of a deleted sale', async () => {
    const rows = async () => (await db.lineEntry.findMany({ where: { saleId: LINE }, orderBy: { position: 'asc' } })).map((e) => `${e.userId}#${e.position}:${e.status}`).join(', ');
    const org = await context('desk', 'light', 'pro'); const q = await open(org, `/organizer/line-queue/${LINE}`);
    await q.getByRole('button', { name: 'Start Line' }).first().click(); await q.waitForTimeout(400); await L.popup(q).getByRole('button', { name: 'Start Line' }).click(); await settle(q, 1200);
    const tabs = {};
    for (const [r, view, theme] of [['line1', 'phone', 'light'], ['line2', 'phone', 'dark'], ['line3', 'desk', 'light']]) {
      const c = await context(view, theme, r); const p = await open(c, `/sales/${LINE}`); await p.locator('section[aria-label="Virtual line"]').getByRole('button', { name: 'Join Line' }).click(); await settle(p, 900); tabs[r] = { c, p, tag: `${view}-${theme}` };
      check('12.2', `${r} joins the line on the sale page`, new RegExp(`You're #\\d in line`).test(await text(p)), (await p.locator('section[aria-label="Virtual line"]').innerText().catch(() => 'no card')).replace(/\n+/g, ' | '));
    }
    await q.reload(); await settle(q, 1000); const e = await W.edit(org, LINE); await e.getByRole('button', { name: 'Delete Sale' }).click(); await e.waitForTimeout(500); await pix(e, 'r-line-delete-question-desk-light');
    const ask = await L.popup(e).innerText().catch(() => ''); await L.popup(e).getByRole('button', { name: /Confirm|Delete/ }).click(); await e.waitForURL(/\/organizer\/sales/, { timeout: 20000 }).catch(() => {}); await settle(e, 800);
    const gone = await db.sale.findUnique({ where: { id: LINE }, select: { deletedAt: true } });
    check('12.2', 'the organizer deletes the sale while three people are in its line', !!gone.deletedAt, `the question said: ${flat(ask)} ; ${short(e)} ; ${await rows()}`);
    // Right after: the first one presses Leave Line in the page that is still open.
    const card = (r) => tabs[r].p.locator('section[aria-label="Virtual line"]'); const has = await card('line1').getByRole('button', { name: 'Leave Line' }).count();
    if (has) { await card('line1').getByRole('button', { name: 'Leave Line' }).click(); await settle(tabs.line1.p, 900); }
    check('12.2', 'someone in line leaves from the page they still have open', has === 1 && /qa-line1#\d:CANCELLED/.test(await rows()) && /You left the line/.test(await text(tabs.line1.p)), `${await rows()} ; ${(flat(await text(tabs.line1.p)).match(/[^|]*line[^|]*/gi) || []).slice(0, 5).join(' / ')}`); await pix(tabs.line1.p, 'r-line-deleted-left-phone-light');
    const me = await call(tabs.line2.p, 'GET', `/lines/${LINE}/my-position`);
    check('12.2', 'the server still tells the next one their place, and that the line is not open', me.status === 200 && me.data.status === 'WAITING' && me.data.open === false && me.data.canJoin === false, JSON.stringify(me));
    await tabs.line2.p.waitForTimeout(17000); await pix(tabs.line2.p, 'r-line-deleted-waiting-phone-dark'); const t2 = await card('line2').innerText().catch(() => 'the card is gone');
    check('12.2', 'someone still waiting sees their place, or reads that the sale is gone, in the page they have open', /in line/.test(t2) || (await tabs.line2.p.getByText(/deleted|canceled|cancelled|no longer|called off/i).count()) > 0, `${flat(t2)} ; ${(await tabs.line2.p.getByText(/deleted|canceled|cancelled|no longer|ended/i).allInnerTexts()).slice(0, 3).join(' / ') || 'no word about the sale being called off'} ; page: ${flat((await text(tabs.line2.p)).slice(0, 220))}`);
    // The organizer's page that is still open, and by request.
    await pix(q, 'r-line-deleted-organizer-before-press-desk-light'); const nx = q.getByRole('button', { name: /^Call Next/ }).first(); const there = await nx.count(); if (there) { await nx.click(); await settle(q, 900); }
    check('12.2', 'the organizer cannot call the next one of a deleted sale', !/NOTIFIED/.test(await rows()), `button there ${there} ; ${await rows()} ; page says: ${(flat(await text(q)).match(/[^|]*(not found|could not|failed|deleted)[^|]*/gi) || ['nothing']).slice(0, 3).join(' / ')}`); await pix(q, 'r-line-deleted-organizer-pressed-desk-light');
    const refused = {}; const id2 = (await db.lineEntry.findFirst({ where: { saleId: LINE, userId: 'qa-line2' } })).id;
    for (const u of [`/lines/${LINE}/next`, `/lines/${LINE}/start`, `/lines/${LINE}/close`, `/lines/${LINE}/notify`, `/lines/entry/${id2}/entered`, `/lines/entry/${id2}/skip`, `/lines/entry/${id2}/remove`]) refused[u.replace(LINE, 'sale').replace(id2, 'entry')] = (await call(q, 'POST', u, {})).status;
    check('12.2', 'calling, starting, closing, texting, letting in, skipping and removing all answer 404', Object.values(refused).every((s) => s === 404) && /qa-line2#\d:WAITING/.test(await rows()), `${JSON.stringify(refused)} ; ${await rows()}`);
    const who = await call(q, 'GET', `/lines/${LINE}/status`); check('12.2', 'the organizer can still see who was in line', who.status === 200 && /Line Shopper 2/.test(JSON.stringify(who.data)), JSON.stringify(who).slice(0, 300));
    await open(org, `/organizer/line-queue/${LINE}`, { page: q }); await shoot(q, 'r-line-deleted-organizer-reopened-desk-light', { full: false }); const off = await q.locator('main button, button').evaluateAll((b) => b.filter((x) => x.offsetParent && /^(Start Line|Call Next|Notify All|Entered|Skip|Remove)/.test(x.innerText.trim()) && !x.disabled).map((x) => x.innerText.trim())); check('12.2', "the organizer's line page of the deleted sale offers nothing that can only fail", !off.length && /This sale was called off/.test(await text(q)), `buttons that answer "Sale not found": ${off.join(', ') || 'none'} ; ${flat((await text(q)).slice(100, 560))}`);
    const nc = await context('phone', 'light', 'new'); const np = await open(nc, '/faq'); const j = await call(np, 'POST', `/lines/${LINE}/join`), pos = await call(np, 'GET', `/lines/${LINE}/my-position`);
    check('12.2', 'nobody new can join: 404', j.status === 404 && pos.status === 404 && pos.data?.canJoin !== true && !/qa-new/.test(await rows()), `${JSON.stringify(j)} ; ${JSON.stringify(pos)}`); await nc.close();
    const again = await call(tabs.line1.p, 'POST', `/lines/${LINE}/join`); check('12.2', 'who left cannot come back either', again.status === 404, JSON.stringify(again));
    const l3 = await call(tabs.line3.p, 'DELETE', `/lines/${LINE}/leave`), l4 = await call(tabs.line3.p, 'DELETE', `/lines/${LINE}/leave`); check('12.2', 'leaving works by request, once', l3.status === 200 && l4.status === 404 && /qa-line3#\d:CANCELLED/.test(await rows()), `${l3.status} then ${l4.status} ; ${await rows()}`);
    await tabs.line2.p.reload(); await settle(tabs.line2.p, 900); await pix(tabs.line2.p, 'r-line-deleted-reloaded-phone-dark'); check('12.2', 'what someone still in line sees after a reload (recorded)', null, `${short(tabs.line2.p)} ; ${flat((await text(tabs.line2.p)).slice(0, 400))}`);
    for (const t of Object.values(tabs)) await t.c.close(); await org.close();
  });

  await step('12.3', 'saved search alerts', async () => {
    const make = (id, title, x = {}) => db.item.create({ data: { id, title, description: 'From one household.', saleId: MAIN, organizerId: 'qa-org-pro', price: 20, category: 'Electronics', condition: 'USED', photoUrls: ['https://res.cloudinary.com/demo/qa-item.jpg'], draftStatus: 'PUBLISHED', embedding: [], createdAt: new Date(), ...x } });
    await make('qa-bake-draft', 'Bakelite Radio Drafted', { draftStatus: 'DRAFT', createdAt: new Date(Date.now() - 48 * H) }); await make('qa-bake-old', 'Bakelite Radio Old', { createdAt: new Date(Date.now() - 48 * H) });
    const at = {};
    for (const [r, view, theme] of [['new', 'phone', 'dark'], ['payer', 'desk', 'light']]) {
      const c = await context(view, theme, r); const p = await open(c, '/search?q=bakelite&tab=items'); at[r] = { c, p, tag: `${view}-${theme}` };
      const s = await call(p, 'POST', '/saved-searches', { name: 'Bakelite radios', filters: { q: 'bakelite', pricesIn: 'cents' }, notifyOnNew: false });
      await open(c, '/shopper/saved-searches', { page: p }); const sw = p.getByRole('switch').first(); await sw.click(); await settle(p, 700);
      check('12.3', `${r} turns alerts on for a saved search`, s.status === 201 && (await db.savedSearch.findFirst({ where: { userId: `qa-${r}` }, orderBy: { createdAt: 'desc' } })).notifyOnNew === true, `${s.status} ; switch ${await sw.getAttribute('aria-checked')}`);
      const none = await call(p, 'GET', '/saved-searches/check-new'); check('12.3', `${r}: nothing new yet`, none.status === 200 && none.data.matches.length === 0, JSON.stringify(none).slice(0, 300));
    }
    await new Promise((r) => setTimeout(r, 1200));
    for (let i = 1; i <= 24; i++) await make(`qa-bake-${i}`, `Bakelite Radio ${String(i).padStart(2, '0')}`);
    for (let i = 1; i <= 3; i++) await make(`qa-bakeheld-${i}`, `Bakelite Jadite Rarity ${i}`, { rarity: 'LEGENDARY', legendaryVisibleAt: new Date(Date.now() + 12 * H) });
    for (const [r, n, sees] of [['new', 24, false], ['payer', 27, true]]) {
      const { c, p, tag } = at[r]; const a = await call(p, 'GET', '/saved-searches/check-new'), m = a.data?.matches?.[0] || {};
      check('12.3', `${r}: all ${n} matches are counted and five are named${sees ? ', the early ones too' : ', none of the early ones'}`, a.status === 200 && a.data.matches.length === 1 && m.count === n && m.items.length === 5 && m.items.some((i) => /Rarity/.test(i.title)) === sees && m.name === 'Bakelite radios' && (sees || !/Rarity|bakeheld/.test(JSON.stringify(a.data))), JSON.stringify(a.data).slice(0, 700));
      await open(c, m.searchPath || '/search', { page: p }); await p.waitForFunction(() => /Showing \d/.test(document.body.innerText), null, { timeout: 12000 }).catch(() => {}); const t = await text(p), total = n + 1; // and the old one
      const first = await p.locator('main a[href^="/items/"]').first().getAttribute('href').catch(() => '');
      check('12.3', `${r}: the path of the alert opens the Items tab with all of them, newest first`, /^\/search\?/.test(m.searchPath || '') && /tab=items/.test(p.url()) && new RegExp(`Showing 1–20 of ${total} items`).test(t) && (await p.locator('aside[aria-label="Search filters"], [aria-label="Search results"]').count()) > 0 && (sees ? /bakeheld/.test(first) : /qa-bake-2[0-4]/.test(first) && !/Rarity/.test(t)), `${m.searchPath} ; ${(t.match(/Showing[^\n]*/) || ['no total'])[0]} ; first ${first}`);
      await pix(p, `r-alert-opens-items-${r}-${tag}`); const twice = await call(p, 'GET', '/saved-searches/check-new'); check('12.3', `${r}: the same matches are not announced twice`, twice.data?.matches?.length === 0, JSON.stringify(twice.data).slice(0, 300));
    }
    // A draft from two days ago is published now, on its edit page.
    const o = await context('desk', 'light', 'pro'); const op = await open(o, '/organizer/edit-item/qa-bake-draft'); const pub = await call(op, 'POST', '/items/qa-bake-draft/publish', {}); check('12.3', 'the organizer publishes a draft from two days ago', pub.status === 200 && (await db.item.findUnique({ where: { id: 'qa-bake-draft' } })).draftStatus === 'PUBLISHED', JSON.stringify(pub).slice(0, 200)); await o.close();
    for (const r of ['new', 'payer']) { const a = await call(at[r].p, 'GET', '/saved-searches/check-new'); check('12.3', `${r}: a draft from before the last check that is published after it is announced`, a.data?.matches?.[0]?.count === 1 && a.data.matches[0].items[0].id === 'qa-bake-draft', `${JSON.stringify(a.data).slice(0, 300)}`); await at[r].c.close(); }
  });

  await step('12.4', "a member's XP is their own", async () => {
    await db.collectorPassport.upsert({ where: { userId: 'qa-gm' }, create: { userId: 'qa-gm', bio: 'Looks for brass lamps.', specialties: ['brass lamps'], categories: ['Furniture'], keywords: [], isPublic: true }, update: { isPublic: true } });
    await db.user.update({ where: { id: 'qa-gm' }, data: { guildXp: 7531 } }); const XP = /guildXp|lifetimeXp|rankUpHistory|7531|7,531/;
    for (const [role, own] of [['', false], ['new', false], ['pro', false], ['gm', true]]) {
      const c = await context('desk', 'light', role); const p = await open(c, '/shopper/profile/qa-gm'); const a = await call(p, 'GET', '/collector-passport/users/qa-gm'), i = await call(p, 'GET', '/users/qa-gm/rank-info'), s = JSON.stringify(a.data);
      check('12.4', `${role || 'signed-out visitor'}: ${own ? 'the own passport has the XP balance' : 'the passport of someone else has no XP'}`, a.status === 200 && (own ? a.data?.user?.guildXp === 7531 || a.data?.guildXp === 7531 || /"guildXp":7531/.test(s) : !XP.test(s)) && /GRANDMASTER/.test(s), s.slice(0, 500));
      check('12.4', `${role || 'signed-out visitor'}: rank details ${own ? 'of their own' : 'of someone else hold no balance or history'}`, own ? i.status === 200 : i.status === 401 || !XP.test(JSON.stringify(i.data)), `${i.status} ${JSON.stringify(i.data).slice(0, 300)}`);
      const t = await text(p); check('12.4', `${role || 'signed-out visitor'}: the profile page opens${own ? '' : ' and says nothing about XP'}`, /Gina Master/.test(t) && (own || !/7,?531|\d XP\b/.test(t)), flat(t.slice(0, 400))); await c.close();
    }
    for (const [view, theme] of CONFIGS) { const c = await context(view, theme, 'new'); const p = await open(c, '/shopper/profile/qa-gm'); await shoot(p, `r-profile-of-someone-else-${view}-${theme}`, { full: false }); await readable(p, '12.4', `the profile page is readable (${view} ${theme})`, '.max-w-3xl'); await c.close(); }
  });

  await step('12.5', 'a trail completion that failed once', async () => {
    const stops = [0, 1, 2].map((n) => ({ id: `qa-stop-${n}`, stopType: 'LANDMARK', stopName: ['Old Mill', 'Clock Tower', 'Boat House'][n], address: `${n + 1} River Walk`, latitude: 42.9634, longitude: -85.6681, baseXp: 3, order: n }));
    await db.treasureTrail.create({ data: { id: 'qa-trail', userId: 'qa-pro', organizerId: 'qa-org-pro', name: 'River Walk Trail', description: 'Three stops along the river.', type: 'DISCOVERY', minStopsRequired: 3, isActive: true, isPublic: true, shareToken: 'qatrail', stops: { create: stops } } });
    const doneRows = (r) => db.trailCompletion.count({ where: { trailId: 'qa-trail', userId: `qa-${r}` } }), paid = async (r) => (await db.pointsTransaction.findMany({ where: { userId: `qa-${r}`, type: 'TRAIL_COMPLETION' } })).map((x) => x.points);
    const c = await context('phone', 'light', 'walker', geo); const p = await open(c, '/trails/qa-trail'); await pix(p, 'r-trail-start-phone-light');
    for (const n of [0, 1]) { await p.getByRole('button', { name: 'Check In', exact: true }).first().click(); await p.waitForFunction((k) => (document.body.innerText.match(/✓ Checked in/g) || []).length === k, n + 1, { timeout: 15000 }).catch(() => {}); await p.waitForTimeout(500); }
    check('12.5', 'two stops are checked in by hand', /2\/3 stops/.test(await text(p)), (await text(p)).match(/\d\/3 stops/)?.[0]);
    // The database refuses the completion once, as when the connection breaks after the last check-in is stored.
    await db.$executeRawUnsafe(`CREATE FUNCTION qa_refuse() RETURNS trigger AS $f$ BEGIN RAISE EXCEPTION 'refused by the test'; END $f$ LANGUAGE plpgsql`); await db.$executeRawUnsafe('CREATE TRIGGER qa_refuse BEFORE INSERT ON "TrailCompletion" FOR EACH ROW EXECUTE FUNCTION qa_refuse()');
    expected.push(/^500 POST \/api\/trails\/qa-trail\/stops\/qa-stop-2\/checkin/); const last = p.getByRole('button', { name: 'Check In', exact: true });
    await last.first().click(); await settle(p, 1500); const failed = await text(p); await pix(p, 'r-trail-last-stop-failed-phone-light');
    check('12.5', 'the last check-in is stored, its completion fails, and the button is still there', (await db.trailCheckIn.count({ where: { trailId: 'qa-trail', userId: 'qa-walker' } })) === 3 && (await doneRows('walker')) === 0 && (await last.count()) === 1 && /Server error|failed|try again/i.test(failed), `buttons ${await last.count()} ; ${(failed.match(/[^\n]*(fail|try again|could not|error)[^\n]*/gi) || ['no message']).slice(0, 3).join(' / ')}`);
    await db.$executeRawUnsafe('DROP TRIGGER qa_refuse ON "TrailCompletion"');
    await last.first().click(); await p.getByText(/Trail Complete! \+/).first().waitFor({ timeout: 9000 }).catch(() => {}); const toast = await p.getByText(/Trail Complete! \+/).first().innerText().catch(() => 'no message'); await pix(p, 'r-trail-completed-phone-light'); await settle(p, 800);
    check('12.5', 'pressing again completes the trail and pays its bonus', (await doneRows('walker')) === 1 && (await paid('walker')).length === 1 && (await paid('walker'))[0] > 0 && /Trail Complete! \+[1-9]/.test(toast) && /3\/3 stops/.test(await text(p)), `${toast} ; completions ${await doneRows('walker')} ; paid ${await paid('walker')}`);
    const xp = async () => (await db.user.findUnique({ where: { id: 'qa-walker' } })).guildXp; const x0 = await xp(); const more = []; for (let i = 0; i < 3; i++) more.push((await call(p, 'POST', '/trails/qa-trail/stops/qa-stop-2/checkin', { latitude: 42.9634, longitude: -85.6681 })).status);
    check('12.5', 'any further try is refused and pays nothing', more.every((s) => s === 409) && (await doneRows('walker')) === 1 && (await paid('walker')).length === 1 && (await xp()) === x0, `${more.join(', ')} ; ${x0} XP before, ${await xp()} after`); await c.close();
    // Two tries at the same moment.
    for (const s of stops) await db.trailCheckIn.create({ data: { trailId: 'qa-trail', stopId: s.id, userId: 'qa-walker2', latitude: 42.9634, longitude: -85.6681, baseXpAwarded: 2 } });
    const c2 = await context('desk', 'dark', 'walker2', geo); const p2 = await open(c2, '/trails/qa-trail'); const both = await Promise.all([0, 1, 2, 0].map((n) => call(p2, 'POST', `/trails/qa-trail/stops/qa-stop-${n}/checkin`, { latitude: 42.9634, longitude: -85.6681 })));
    check('12.5', 'four tries at the same moment complete it once', (await doneRows('walker2')) === 1 && (await paid('walker2')).length === 1 && both.filter((b) => b.status === 200).length === 1, `${both.map((b) => b.status).join(', ')} ; completions ${await doneRows('walker2')} ; paid ${await paid('walker2')} ; trail count ${(await db.treasureTrail.findUnique({ where: { id: 'qa-trail' } })).completionCount}`);
    await p2.reload(); await settle(p2, 900); await pix(p2, 'r-trail-completed-desk-dark'); await c2.close();
  });

  await step('12.6', 'a category page lets a held item go', async () => {
    const LOCKET = 'Garnet Rose Locket', SMALL = 'cqalinedays00000000000000'; // the page source of a large sale holds its first items only
    await db.item.create({ data: { id: 'qa-locket', title: LOCKET, description: 'In its box.', saleId: SMALL, organizerId: 'qa-org-pro', price: 140, category: 'Jewelry & Watches', condition: 'USED', photoUrls: ['https://res.cloudinary.com/demo/qa-item.jpg'], draftStatus: 'PUBLISHED', embedding: [], createdAt: new Date(Date.now() - 48 * H) } });
    const pages = ['/categories/jewelry', '/categories/Jewelry%20%26%20Watches', '/items/qa-locket', `/sales/${SMALL}`], src = async (u) => (await (await fetch(BASE + u)).text()).includes(LOCKET); const r = await fetch(`${BASE}/api/revalidate?secret=${process.env.REVALIDATE_SECRET}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: pages }) });
    const before = {}; for (const u of pages) before[u] = await src(u);
    check('12.6', 'before: the public item is in the source of its pages', Object.values(before).every(Boolean), `${r.status} ; ${JSON.stringify(before)}`);
    const c = await context('desk', 'light', 'pro'); const p = await open(c, '/organizer/edit-item/qa-locket'); const box = p.locator('#isLegendary'); if (!(await box.isVisible().catch(() => false))) await p.getByRole('button', { name: /More options/ }).click();
    await box.check(); await pix(p, 'r-category-item-marked-legendary-desk-light', box); await p.getByRole('button', { name: 'Save Changes' }).click(); const t0 = Date.now(); await settle(p, 1000); const it = await db.item.findUnique({ where: { id: 'qa-locket' } }); check('12.6', 'the organizer marks it Legendary', it.isLegendary && it.legendaryVisibleAt > new Date(), `${it.isLegendary} until ${it.legendaryVisibleAt?.toISOString()}`); await c.close();
    const went = {}; while (Date.now() - t0 < 120000 && Object.keys(went).length < pages.length) { for (const u of pages) if (!(u in went) && !(await src(u))) went[u] = Math.round((Date.now() - t0) / 1000); await new Promise((s) => setTimeout(s, 1000)); }
    check('12.6', 'its category pages, its own page and the sale page let it go within a minute', pages.every((u) => went[u] <= 60), `gone after (seconds): ${JSON.stringify(went)}`);
    for (const [role, view, theme, sees] of [['', 'phone', 'light', false], ['', 'desk', 'dark', false], ['payer', 'desk', 'light', true]]) { const x = await context(view, theme, role); const q = await open(x, '/categories/jewelry'); await q.waitForTimeout(1500); const t = await text(q); check('12.6', `/categories/jewelry ${role ? 'still shows it to a member with the pass' : 'does not show it to a visitor'} (${view} ${theme})`, t.includes(LOCKET) === sees && /Jewelry/i.test(t), flat(t.slice(0, 300))); await pix(q, `r-category-jewelry-${role || 'signed-out'}-${view}-${theme}`); await x.close(); }
  });

  for (const [view, theme, n] of [['desk', 'light', 1], ['phone', 'dark', 2]]) await step('12.7', `a one-day sale from start to print kit (${view} ${theme})`, async () => {
    const tag = `${view}-${theme}`, title = `Lantern Lane One Day Sale ${n}`, D = W.day(9 + n); const c = await context(view, theme, 'pro'), anon = await context(view, theme); const p = await c.newPage(); await W.listen(p); await open(c, '/organizer/create-sale', { page: p });
    await W.stepOne(p, { type: 'ESTATE', title, description: 'Lamps, tools and a full kitchen.' }); await W.next(p); await W.place(p); await W.dates(p, { start: D, end: D, opens: '09:00', closes: '15:00' }); await W.next(p);
    const up = await W.addPhotos(p, [W.photo(n)]); await p.reload(); await settle(p, 1200);
    const f = { title: await W.nameBox(p).inputValue() }; await shoot(p, `r-one-day-after-reload-${tag}`, { full: false }); await W.next(p); f.start = await p.getByLabel('Start date').inputValue(); f.end = await p.getByLabel('End date').inputValue(); f.address = await p.locator('#address').inputValue(); await W.next(p); await p.waitForTimeout(500); f.photos = await W.shownPhotos(p);
    check('12.7', `a quick reload right after the photo: text, day, address and photo are still there (${tag})`, up.length === 1 && f.title === title && f.start === D && f.end === D && f.address === '412 Quince Hollow Rd' && W.same(f.photos, up), JSON.stringify(f)); await pix(p, `r-one-day-photo-after-reload-${tag}`);
    await W.next(p); await W.next(p); await W.publish(p); await W.live(p); await pix(p, `r-one-day-live-${tag}`); const [row, ...others] = await W.mine('pro', title), s = await W.stored(row.id);
    check('12.7', `published once, for one day, with its photo (${tag})`, !others.length && s.status === 'PUBLISHED' && s.start === W.iso(D, '09:00') && s.end === W.iso(D, '15:00') && W.same(s.photos, up), JSON.stringify(s));
    // An item typed in by hand, then a set of six.
    await open(c, `/organizer/add-items/${row.id}`, { page: p }); await p.getByRole('button', { name: 'Manual Entry' }).click(); await p.getByLabel('Item title').fill(`Crystal Wine Glasses ${n}`); await p.locator('input[aria-label="0.00"]').first().fill('36');
    await p.locator('form select').filter({ has: p.locator('option', { hasText: /^Category$/ }) }).first().selectOption({ index: 1 }); await p.locator('form select').filter({ has: p.locator('option', { hasText: /^Condition$/ }) }).first().selectOption('USED'); await pix(p, `r-one-day-add-item-${tag}`, p.getByRole('button', { name: 'Save Item' }));
    await p.getByRole('button', { name: 'Save Item' }).click(); await settle(p, 1800); const it = await db.item.findFirst({ where: { saleId: row.id } }); check('12.7', `an item is added to it (${tag})`, it?.title === `Crystal Wine Glasses ${n}` && Number(it.price) === 36, JSON.stringify(it && { title: it.title, price: it.price, draft: it.draftStatus, category: it.category }));
    await open(c, `/organizer/edit-item/${it.id}`, { page: p }); const pieces = p.locator('label', { hasText: 'Pieces in this lot' }).locator('xpath=following-sibling::input'); if (!(await pieces.isVisible().catch(() => false))) for (const b of await p.locator('button[aria-expanded="false"]').all()) await b.click({ timeout: 2000 }).catch(() => {});
    await pieces.fill('6'); await p.keyboard.press('Tab'); await pix(p, `r-one-day-lot-of-six-${tag}`, pieces); await p.getByRole('button', { name: 'Save Changes' }).click(); await settle(p, 1800); const saved = await db.item.findUnique({ where: { id: it.id } });
    if (saved.draftStatus !== 'PUBLISHED') { console.log('ITEM STATE', saved.draftStatus); }
    const v = await W.visit(anon, row.id, async (q) => (await text(q)).includes(`Crystal Wine Glasses ${n}`)), vb = await text(v.page), when = await W.when(v.page);
    check('12.7', `a visitor sees the sale, its one day and its item (${tag})`, v.status === 200 && vb.includes(title) && when.includes(W.long(D)) && /9:00 AM – 3:00 PM/.test(when) && !when.includes('→') && vb.includes(`Crystal Wine Glasses ${n}`), `after ${v.seconds}s ; ${when} ; item ${saved.draftStatus}`); await shoot(v.page, `r-one-day-sale-page-${tag}`, { full: false });
    await v.page.locator(`a[href="/items/${it.id}"]`).first().click(); await v.page.waitForURL(/\/items\//); await settle(v.page, 1000); const lot = await v.page.locator('[data-testid="lot-piece-count"]').innerText().catch(() => 'missing');
    check('12.7', `its page says what is in the lot (${tag})`, /This lot has 6 pieces, sold together\./.test(lot), lot); await pix(v.page, `r-one-day-item-lot-${tag}`, '[data-testid="lot-piece-count"]'); await v.page.close();
    const sp = await open(anon, `/search?q=${encodeURIComponent(title)}`); await sp.waitForTimeout(800); check('12.7', `search finds the sale (${tag})`, (await sp.locator(`main a[href*="/sales/${row.id}"]`).count()) > 0, (await text(sp)).slice(0, 200)); await sp.close();
    await open(c, `/organizer/print-kit/${row.id}`, { page: p }); await p.waitForTimeout(800); const k = await text(p); const qr = await p.locator('img[src*="qrserver"]').evaluateAll((i) => i.map((x) => decodeURIComponent(x.src)));
    check('12.7', `the print kit has the sale, its item and working codes (${tag})`, k.includes(title) && (await p.content()).includes(`Crystal Wine Glasses ${n}`) && qr.some((q) => q.includes(`/sales/${row.id}`)) && !/Couldn't load|Failed to load|Something went wrong/i.test(k), `${qr.length} codes: ${qr.slice(0, 4).map((q) => q.split('data=').pop().slice(0, 90)).join(' , ')} ; ${flat(k.slice(0, 500))}`); await shoot(p, `r-one-day-print-kit-${tag}`, { full: false }); await pix(p, `r-one-day-print-kit-tag-${tag}`, p.getByText(`Crystal Wine Glasses ${n}`).first());
    await c.close(); await anon.close();
    if (n === 1) await db.sale.update({ where: { id: row.id }, data: { status: 'ENDED' } }); // PRO runs three at once
  });

  for (const [view, theme, n] of [['desk', 'light', 1], ['phone', 'dark', 2], ['phone', 'light', 3]]) await step('12.9', `a fourth sale on PRO (${view} ${theme})`, async () => {
    const tag = `${view}-${theme}`, title = `Fourth Sale ${n}`, c = await context(view, theme, 'pro'), p = await c.newPage(); await W.listen(p); await open(c, '/organizer/create-sale', { page: p });
    await W.stepOne(p, { type: 'YARD', title }); await W.next(p); await W.place(p); await W.dates(p, { start: W.day(20), end: W.day(20), opens: '09:00', closes: '15:00' }); await W.next(p); await W.next(p); await W.next(p); await p.waitForTimeout(400);
    await p.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)); await W.publish(p); await settle(p, 2500); await pix(p, `r-plan-limit-as-it-stands-${tag}`);
    const note = p.getByText('Concurrent Sales Limit Reached'); const seen = await note.evaluate((e) => { const r = e.getBoundingClientRect(); return { top: Math.round(r.top), screen: innerHeight, on: r.top >= 60 && r.bottom <= innerHeight - 60 }; }).catch(() => null); const live = (await W.mine('pro', title)).filter((x) => x.status === 'PUBLISHED').length;
    check('12.9', `the plan's limit is said and nothing is published (${tag})`, !!seen && !live, `${JSON.stringify(seen)} ; published ${live}`);
    check('12.9', `the reason can be read right after the press, in the box or in a pop-up message (${tag})`, seen?.on === true || /maximum number of active sales/.test(await W.said(p)), `box ${JSON.stringify(seen)} ; pop-ups: ${(await W.said(p)).slice(-200)}`);
    await pix(p, `r-plan-limit-message-${tag}`, note.first()); const box = (await note.first().locator('xpath=..').innerText().catch(() => '')).replace(/\n+/g, ' | '); check('12.9', `a PRO member is not told to upgrade to PRO (${tag})`, box !== '' && !/Upgrade to PRO/.test(box), box); await c.close();
  });

  for (const role of ['team', 'pro']) await step('12.8', `${role} after the changes`, async () => { // the person helping with the sale can still work
    const c = await context('phone', 'light', role); const p = await open(c, `/organizer/line-queue/cqalinedays00000000000000`); await shoot(p, `r-line-page-${role}-phone-light`, { full: false }); const at = /line-queue\/cqalinedays/.test(p.url()) && /Virtual Line/.test(await text(p)), st = await call(p, 'GET', '/lines/cqalinedays00000000000000/status'); check('12.8', `${role} opens the line page of the workspace's sale${role === 'team' ? ' (a helper without an organizer account: recorded)' : ''}`, role === 'team' ? null : at, `${at ? 'open' : 'sent to ' + short(p)} ; the server answers ${st.status} ${JSON.stringify(st.data).slice(0, 120)}`); await c.close();
  });
});
