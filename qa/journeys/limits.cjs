// The new limits, each tried through the page a person uses and then harder by request; the paying Grandmaster; new
// redirects; plan limits on the edit page; signing out in another tab on every member page; trail XP; items without a photo.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const L = require('../lib.cjs');
const { db, H, OUT, BASE, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call, pix, readable, expected } = L;
expected.push(/^503 GET \/api\/square/);
const MAIN = 'cqamain000000000000000000', DAY = 24 * H;
const geo = { geolocation: { latitude: 42.9634, longitude: -85.6681 }, permissions: ['geolocation'] };
const flat = (s) => String(s).replace(/\s*\n+\s*/g, ' | ');
const short = (page) => page.url().replace(BASE, '');
const xp = async (u) => (await db.user.findUnique({ where: { id: `qa-${u}` }, select: { guildXp: true } })).guildXp;
const points = async (u, type) => (await db.pointsTransaction.findMany({ where: { userId: `qa-${u}`, type } })).reduce((n, r) => n + r.points, 0);
const names = async (page) => (await page.locator('header, nav').first().innerText().catch(() => '')).replace(/\n+/g, ' ');

main(async () => {
  const { password } = await db.user.findUnique({ where: { id: 'qa-new' }, select: { password: true } });
  const member = (key, name, x = {}) => db.user.create({ data: { id: `qa-${key}`, email: `qa-${key}@example.com`, name, password, emailVerified: true, emailVerifiedAt: new Date(), ageVerifiedAt: new Date(), referralCode: `QA${key.toUpperCase()}`, createdAt: new Date(Date.now() - 90 * DAY), ...x } });
  await member('scan1', 'Sid Scanner'); await member('scan2', 'Sue Scanner'); await member('invite', 'Ivy Inviter'); await member('friend', 'Finn Friend'); await member('trail', 'Tara Trail');
  for (const r of ['scan1', 'scan2', 'invite', 'trail', 'pro', 'team', 'new', 'simple', 'payer', 'gmpay', 'admin']) await step('14-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });
  const item = (id, title, x = {}) => db.item.create({ data: { id, title, description: 'From one household.', saleId: MAIN, organizerId: 'qa-org-pro', price: 20, category: 'Furniture', condition: 'GOOD', photoUrls: ['https://res.cloudinary.com/demo/qa-item.jpg'], draftStatus: 'PUBLISHED', embedding: [], createdAt: new Date(Date.now() - DAY), ...x } });
  for (let i = 1; i <= 26; i++) await item(`qa-scan-${i}`, `Kitchen Stool ${i}`);

  await step('14.1', 'item QR scans', async () => {
    const c = await context('phone', 'light', 'scan1', geo); const p = await open(c, '/items/qa-scan-1?utm_source=qr_item'); await p.getByText(/Scan recorded|reached/).first().waitFor({ timeout: 15000 }).catch(() => {}); const first = await p.locator('[role="status"]').allInnerTexts();
    check('14.1', 'the first scan pays 3 XP and says so', first.some((t) => /Scan recorded\. \+3 XP/.test(t)) && (await points('scan1', 'TREASURE_HUNT_SCAN')) === 3, flat(first.join(' ; '))); await pix(p, 'scan-first-phone-light', '[role="status"]:has-text("Scan recorded")');
    const said = []; for (let i = 1; i <= 20; i++) { const r = await call(p, 'GET', `/items/qa-scan-${i}/qr/scan?latitude=42.9634&longitude=-85.6681&accuracy=10`); said.push(`${r.status}:${r.data?.xpAwarded ?? r.data?.message}`); }
    const at20 = await points('scan1', 'TREASURE_HUNT_SCAN'); check('14.1', 'twenty items pay 60 XP, the same item twice pays nothing', at20 === 60, `${at20} XP ; ${said.join(' , ')}`);
    for (const [view, theme, n] of [['phone', 'light', 21], ['desk', 'dark', 22], ['phone', 'dark', 23], ['desk', 'light', 24]]) {
      const x = await context(view, theme, 'scan1', geo); const q = await open(x, `/items/qa-scan-${n}?utm_source=qr_item`); await q.getByText(/Scan recorded|reached/).first().waitFor({ timeout: 15000 }).catch(() => {}); const t = (await q.locator('[role="status"]').allInnerTexts()).join(' ; ');
      check('14.1', `the next one pays nothing and says why (${view} ${theme})`, /You reached today's limit of 60 XP for treasure hunt scans\. You can earn more tomorrow\./.test(t) && !/\+\d+ XP/.test(t) && (await points('scan1', 'TREASURE_HUNT_SCAN')) === 60, flat(t)); await shoot(q, `scan-limit-${view}-${theme}`, { full: false, at: '[role="status"]:has-text("limit")' }); await x.close();
    }
    await c.close();
    const d = await context('phone', 'light', 'scan2', geo); const e = await open(d, '/faq'); let slow = 0; const other = (async () => { for (let k = 0; k < 12; k++) { const t0 = Date.now(); await fetch('http://localhost:3001/api/sales/cqamain000000000000000000').catch(() => {}); slow = Math.max(slow, Date.now() - t0); await new Promise((r) => setTimeout(r, 250)); } })(); const all = await Promise.all(Array.from({ length: 26 }, (_, i) => call(e, 'GET', `/items/qa-scan-${i + 1}/qr/scan?latitude=42.9634&longitude=-85.6681&accuracy=10`)));
    await other; check('14.1', 'all 26 get an answer (200, or 503 "busy"), and other visitors are not held up for seconds', all.every((r) => r.status < 500 || (r.status === 503 && r.data?.code === 'BUSY')) && slow < 3000, `${all.filter((r) => r.status >= 500).length} of 26 answered with an error or busy ; another visitor waited at most ${slow} ms for a sale page`); check('14.1', '26 scans sent at the same moment pay 60 XP together, not more', (await points('scan2', 'TREASURE_HUNT_SCAN')) === 60 && (await xp('scan2')) <= 60, `${await points('scan2', 'TREASURE_HUNT_SCAN')} XP ; balance ${await xp('scan2')} ; ${all.map((r) => r.status).join(',')}`); await d.close();
  });

  await step('14.2', 'appraisals', async () => {
    await db.appraisalRequest.create({ data: { id: 'qa-appraise', submittedByUserId: 'qa-pro', itemTitle: 'Walnut Mantel Clock', itemDescription: 'Runs, chimes on the hour.', itemCategory: 'Furniture', expiresAt: new Date(Date.now() + 7 * DAY), photos: { create: [{ cloudinaryUrl: 'https://res.cloudinary.com/demo/qa-item.jpg' }] } } });
    const why = 'The movement and the case are original, and two alike sold for this much last month.'; const n = () => db.appraisalResponse.count({ where: { requestId: 'qa-appraise' } });
    for (const [role, view, theme] of [['pro', 'desk', 'light'], ['pro', 'phone', 'dark'], ['team', 'phone', 'light'], ['new', 'desk', 'dark']]) {
      const c = await context(view, theme, role); const p = await c.newPage(); await require('../wizard.cjs').listen(p); await open(c, '/shopper/appraisals', { page: p }); const before = await xp(role), had = await n(), add = p.getByRole('button', { name: 'Add My Estimate' }).first(); const offered = await add.count();
      if (offered) { await add.click(); await p.waitForTimeout(300); const f = p.locator('form').filter({ hasText: 'Submit Your Estimate' }); await f.locator('input[type="number"]').nth(0).fill('80'); await f.locator('input[type="number"]').nth(1).fill('140'); await f.locator('textarea').fill(why); await f.locator('button[type="submit"]').click(); await p.waitForTimeout(1200); await pix(p, `appraisal-${role}-${view}-${theme}`); await settle(p, 600); }
      const s = await require('../wizard.cjs').said(p), now = await n(), own = role !== 'new';
      check('14.2', own ? `${role === 'pro' ? 'who asked' : 'someone on their team'} cannot value it, and reads why (${view} ${theme})` : 'someone else can value it', own ? now === had && (await xp(role)) === before && (!offered || /from you or your team, so someone else has to value it/.test(s)) : now === had + 1 && /submitted successfully/.test(s), `form offered ${offered} ; answers ${had} then ${now} ; XP ${before} then ${await xp(role)} ; said: ${flat(s).slice(-220)}`); await c.close();
    }
    await db.appraisalRequest.create({ data: { id: 'qa-appraise-2', submittedByUserId: 'qa-pro', itemTitle: 'Tin Lantern', expiresAt: new Date(Date.now() + 7 * DAY) } }); const c = await context('desk', 'light', 'pro'); const p = await open(c, '/faq'); const r = await call(p, 'POST', '/appraisals/qa-appraise-2/responses', { estimatedLow: 100, estimatedHigh: 200, reasoning: why }); check('14.2', 'by request it is refused with 403', r.status === 403 && /someone else has to value it/.test(r.data?.message || ''), JSON.stringify(r)); await c.close();
  });

  await step('14.3', 'the reward for an invited friend', async () => {
    await db.referralReward.create({ data: { id: 'qa-reward', referrerId: 'qa-invite', referredUserId: 'qa-friend', rewardType: 'POINTS', rewardValue: 500 } });
    const c = await context('phone', 'light', 'invite'); const p = await open(c, '/shopper/referrals'); await shoot(p, 'referrals-phone-light', { full: false }); const x0 = await xp('invite'); const claim = () => call(p, 'POST', '/referrals/claim/qa-reward');
    const a = await claim(); check('14.3', 'without a purchase the claim is refused, with the reason, and pays nothing', a.status === 409 && a.data?.state === 'NO_PURCHASE' && /once your friend makes their first purchase of \$1 or more, paid by card/.test(a.data.message) && (await xp('invite')) === x0, `${JSON.stringify(a)} ; XP ${x0} then ${await xp('invite')}`);
    const buy = (id, x) => db.purchase.create({ data: { id, userId: 'qa-friend', itemId: 'qa-scan-1', saleId: MAIN, amount: 12, status: 'PAID', ...x } });
    await buy('qa-buy-cash', { squarePaymentId: 'cash_qa_1' }); const b = await claim(); await buy('qa-buy-cent', { squarePaymentId: 'QaRealRef0', amount: 0.5, itemId: 'qa-scan-2' }); const b2 = await claim();
    check('14.3', 'a cash sale typed in by hand and a payment of 50 cents do not count', b.status === 409 && b2.status === 409 && (await xp('invite')) === x0, `${JSON.stringify(b)} ; ${JSON.stringify(b2)}`);
    await buy('qa-buy-refund', { squarePaymentId: 'QaRealRef1', status: 'REFUNDED', itemId: 'qa-scan-3' }); const d = await claim(); check('14.3', 'nor does a refunded one', d.status === 409 && (await xp('invite')) === x0, JSON.stringify(d));
    await buy('qa-buy-card', { squarePaymentId: 'QaRealRef2', itemId: 'qa-scan-4' }); const fresh = await claim(); check('14.3', 'a card purchase of today is not paid yet, and the answer names the 14 days', fresh.status === 409 && fresh.data?.state === 'SETTLING' && /14 days old and was not refunded/.test(fresh.data.message) && (await xp('invite')) === x0, JSON.stringify(fresh)); await db.purchase.update({ where: { id: 'qa-buy-card' }, data: { createdAt: new Date(Date.now() - 15 * DAY) } }); const many = await Promise.all([claim(), claim(), claim()]); const ok = many.filter((m) => m.status === 200); const paid = await db.pointsTransaction.findMany({ where: { userId: 'qa-invite', type: 'REFERRAL_FIRST_PURCHASE' } });
    check('14.3', 'after a real card purchase that is 15 days old it is paid, once, also when pressed three times at once', ok.length === 1 && paid.length === 1 && paid[0].points === 500, `${JSON.stringify(many)} ; ledger ${JSON.stringify(paid.map((r) => [r.type, r.points]))} ; XP ${x0} then ${await xp('invite')}`);
    const other = await context('desk', 'light', 'new'); const o = await open(other, '/faq'); const w = await call(o, 'POST', '/referrals/claim/qa-reward'); check('14.3', 'nobody else can claim it', w.status === 403, JSON.stringify(w)); await other.close(); await c.close();
  });

  await step('14.4', 'login days of an invited friend', async () => {
    await db.referralTranche.create({ data: { id: 'qa-tranche', referrerId: 'qa-invite', referredUserId: 'qa-friend' } }); const days = async () => (await db.referralTranche.findUnique({ where: { id: 'qa-tranche' } })); const A = () => db.pointsTransaction.findMany({ where: { userId: 'qa-invite', type: { contains: 'TRANCHE_A' } } });
    for (let i = 0; i < 3; i++) { const { ctx } = await signIn('friend', i % 2 ? 'phone' : 'desk'); await ctx.close(); }
    await Promise.all([1, 2, 3, 4].map(() => fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify({ email: 'qa-friend@example.com', password: L.PASSWORD }) }).then((r) => r.status))); await new Promise((r) => setTimeout(r, 1500));
    const one = await days(); check('14.4', 'seven logins on one day count as one day and pay nothing', one.loginsOnDistinctDays === 1 && !one.trancheAReleasedAt, `${one.loginsOnDistinctDays} day ; paid ${(await A()).length}`);
    const counts = []; for (let back = 1; back <= 2; back++) { // the day that was counted is moved into the past, then a login today
      const today = new Date().toISOString().slice(0, 10), then = new Date(Date.now() - back * DAY).toISOString().slice(0, 10); const row = await db.pointsTransaction.findFirst({ where: { userId: 'qa-friend', type: 'REFERRED_LOGIN_DAY', idempotencyKey: { endsWith: today } } }); await db.pointsTransaction.update({ where: { id: row.id }, data: { idempotencyKey: row.idempotencyKey.replace(today, then), createdAt: new Date(Date.now() - back * DAY) } });
      const { ctx } = await signIn('friend'); await ctx.close(); await new Promise((r) => setTimeout(r, 900)); counts.push((await days()).loginsOnDistinctDays);
    }
    const end = await days(); const ledger = (await db.pointsTransaction.findMany({ where: { userId: 'qa-invite' } })).map((r) => `${r.type} ${r.points}`); check('14.4', 'the second and third day count, and the third pays 100 XP once', counts.join() === '2,3' && !!end.trancheAReleasedAt && ledger.filter((l) => / 100$/.test(l)).length === 1, `days ${counts.join(', ')} ; ${ledger.join(' ; ')}`);
  });

  await step('14.5', 'a paying member who reaches Grandmaster', async () => {
    const log = path.join(OUT, 'square.log'), charges = () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } };
    const run = () => { const out = execFileSync('npx', ['tsx', path.resolve('qa/passjob.ts')], { cwd: path.resolve('packages/backend'), env: { ...process.env, QA_ROOT: path.resolve('.'), NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${path.resolve('qa/outside.cjs')}`, NODE_ENV: 'development', SQUARE_ACCESS_TOKEN: 'qa-stand-in', SQUARE_PLATFORM_LOCATION_ID: 'QA-LOCATION' }, encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] }); console.log('JOB', flat(out).slice(-900)); return out; };
    const who = async (k) => db.user.findUnique({ where: { id: `qa-${k}` } }), due = new Date(Date.now() - 2 * H), later = new Date(due.getTime() + 30 * DAY);
    const of = (k) => charges().filter((x) => x.body.reference_id === `qa-${k}`); const told = (k) => db.notification.findMany({ where: { userId: `qa-${k}`, type: 'HUNT_PASS_INCLUDED_NOTICE' } });
    await db.user.updateMany({ where: { id: { notIn: ['qa-payer', 'qa-gmpay', 'qa-bdgood'] }, huntPassBillingProcessor: 'square' }, data: { huntPassExpiry: new Date(Date.now() + 20 * DAY) } });
    await db.user.updateMany({ where: { id: { in: ['qa-payer', 'qa-gmpay', 'qa-bdgood'] } }, data: { huntPassExpiry: due } }); await db.user.update({ where: { id: 'qa-bdgood' }, data: { huntPassCancelAtPeriodEnd: true } }); await db.notification.deleteMany({ where: { userId: 'qa-gmpay' } });
    run(); const g1 = await who('gmpay'), n1 = await told('gmpay');
    check('14.5', 'on the day the payment is due the Grandmaster is told and not charged', n1.length === 1 && !of('gmpay').length && +g1.huntPassExpiry === +due && g1.huntPassActive, `told ${n1.length}: ${n1[0]?.body} ; charges ${of('gmpay').length}`);
    check('14.5', 'a member below Grandmaster renews as before, $4.99 once', of('payer').length === 1 && Number(of('payer')[0].body.amount_money.amount) === 499 && +(await who('payer')).huntPassExpiry === +later, JSON.stringify(of('payer').map((x) => x.body.amount_money)));
    check('14.5', 'a Grandmaster who had cancelled is not charged and the paid pass ends', !of('bdgood').length && !(await who('bdgood')).huntPassActive, `charges ${of('bdgood').length}`);
    for (const [view, theme] of CONFIGS) { const c = await context(view, theme, 'gmpay'); const p = await open(c, '/notifications'); const t = await text(p); check('14.5', `the notice can be read in the app (${view} ${theme})`, /Hunt Pass is included with your rank/.test(t) && /still renews at \$4\.99 a month until you cancel it/.test(t), (t.match(/Your Grandmaster rank[^\n]*/) || ['not there'])[0]); await shoot(p, `pass-notice-${view}-${theme}`, { full: false }); if (view === 'phone' && theme === 'light') { await open(c, '/shopper/hunt-pass', { page: p }); await pix(p, 'pass-page-told-phone-light'); check('14.5', 'and the Hunt Pass page offers to cancel', /Cancel/.test(await text(p)), flat((await text(p)).match(/[^\n]*[Cc]ancel[^\n]*/g)?.join(' ; '))); } await c.close(); }
    const age = async (d) => db.notification.updateMany({ where: { userId: 'qa-gmpay', type: 'HUNT_PASS_INCLUDED_NOTICE' }, data: { createdAt: new Date(Date.now() - d) } });
    await age(DAY); run(); await age(3 * DAY - H); run(); check('14.5', 'one day and nearly three days later: still not charged, not told again', !of('gmpay').length && (await told('gmpay')).length === 1 && +(await who('gmpay')).huntPassExpiry === +due, `charges ${of('gmpay').length} ; notices ${(await told('gmpay')).length}`);
    await age(3 * DAY + H); run(); const g3 = await who('gmpay'); run(); check('14.5', 'after three days without cancelling it renews once at $4.99, from its own date', of('gmpay').length === 1 && Number(of('gmpay')[0].body.amount_money.amount) === 499 && +g3.huntPassExpiry === +later && (await told('gmpay')).length === 1, `charges ${JSON.stringify(of('gmpay').map((x) => x.body.amount_money))} ; paid until ${g3.huntPassExpiry.toISOString()}`);
    check('14.5', 'every charge went to the stand-in, none to Square', charges().every((x) => /squareupsandbox\.com/.test(x.url)), `${charges().length} calls`);
  });

  await step('14.6', 'the new redirects', async () => {
    const links = { '/settings/notifications': [/^\/(shopper|organizer)\/settings/, /Settings/], '/settings/interests': [/^\/(shopper|organizer)\/settings/, /Settings/], '/signup': [/^\/register/, /Create|Sign up/i], '/invoices/qa-any': [/^\/shopper\/history\?view=receipts$/, /Receipt|Purchase|History/i], '/broadcasts/qa-any': [/^\/notifications$/, /Notifications/i], [`/organizer/sales/${MAIN}/items`]: [new RegExp(`^/organizer/add-items/${MAIN}$`), /Willow Farm|Add Items/i], '/item/qa-lamp': [/^\/items\/qa-lamp$/, /Brass Desk Lamp/], [`/sale/${MAIN}`]: [new RegExp(`^/sales/${MAIN}$`), /Willow Farm/] };
    for (const [role, view, theme] of [['', 'desk', 'light'], ['new', 'phone', 'dark'], ['pro', 'phone', 'light'], ['new', 'desk', 'light']]) {
      const c = await context(view, theme, role); const p = await c.newPage();
      for (const [from, [to, say]] of Object.entries(links)) {
        await open(c, from, { page: p }); await p.waitForTimeout(700); const u = short(p), t = await text(p); const mine = role !== '' && !(role === 'new' && /organizer/.test(from)), open_ = /^\/(signup|item\/|sale\/)/.test(from);
        const landed = to.test(u) && say.test(t), login = /^\/login\?redirect=/.test(u) || (/^\/login/.test(u)), gone = /Page not found|could not be found/i.test(t); const plain = landed && t.replace(/\s+/g, '').length > 150;
        check('14.6', `${from} (${role || 'signed out'}, ${view} ${theme})`, !gone && (from === '/signup' && role ? !gone : mine || open_ ? plain : login || plain || (role === 'new' && u === '/')), `${u} ; ${flat(t.replace(/^[\s\S]*?(Host a Sale|Sign In|Login)/, '')).slice(0, 170)}`); await pix(p, `redirect-${from.replace(/^\//, '').replace(/\W+/g, '-').slice(0, 30)}-${role || 'out'}-${view}-${theme}`);
      }
      await c.close();
    }
    // signed out: after signing in one arrives where one was going
    const c = await context('desk', 'light'); const p = await open(c, '/invoices/qa-any'); await p.waitForTimeout(1200); if (!/login/.test(p.url())) { const a = p.locator('main a[href^="/login"]').first(); if (await a.count()) await a.click(); await p.waitForTimeout(900); }
    if (/login/.test(p.url())) { await p.locator('input[type="email"]').first().fill('qa-new@example.com'); await p.locator('input[type="password"]').first().fill(L.PASSWORD); await p.locator('form button[type="submit"]').first().click(); await p.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 25000 }).catch(() => {}); await settle(p, 900); }
    check('14.6', 'an invoice link opened signed out leads through sign-in to the receipts', /\/shopper\/history/.test(short(p)), short(p)); await c.close();
  });

  await step('14.7', 'the plan limit on the edit page', async () => {
    const draft = async (id, org, user) => db.sale.create({ data: { id, organizerId: org, title: 'Quarry Road Sale', description: 'Tools and lamps.', startDate: new Date(Date.now() + 3 * DAY), endDate: new Date(Date.now() + 3 * DAY + 6 * H), address: '100 Sample St', city: 'Grand Rapids', state: 'MI', zip: '49503', lat: 42.9634, lng: -85.6681, status: 'DRAFT', photoUrls: ['https://res.cloudinary.com/demo/qa-sale.jpg'] } });
    await draft('cqadraftpro00000000000000', 'qa-org-pro'); await draft('cqadraftsimple00000000000', 'qa-org-simple');
    for (const [role, id, want, not] of [['pro', 'cqadraftpro00000000000000', /Your PRO plan allows 3 at a time\. TEAMS has no limit on sales at once\./, /Upgrade to PRO/], ['simple', 'cqadraftsimple00000000000', /Your SIMPLE plan allows 1 at a time\. PRO runs up to 3 sales at once\./, /Upgrade to TEAMS/]]) for (const [view, theme] of role === 'pro' ? CONFIGS : [['desk', 'dark'], ['phone', 'light']]) {
      const tag = `${role}-${view}-${theme}`, c = await context(view, theme, role); const p = await require('../wizard.cjs').edit(c, id); await p.getByRole('button', { name: 'Publish', exact: true }).first().click(); await p.waitForTimeout(1200);
      for (const n of [/Publish free/i, 'Publish, then add items', /^Publish/]) { const d = L.popup(p); if (!(await d.count())) break; const b = d.getByRole('button', { name: n }).first(); if (await b.count()) { await b.click(); await p.waitForTimeout(1800); } }
      await settle(p, 900); const t = (await text(p)).replace(/\s*\n\s*/g, ' '), s = await db.sale.findUnique({ where: { id } }); const up = await p.locator('main a:visible').filter({ hasText: /^\s*Upgrade to (PRO|TEAMS)\s*$/ }).allInnerTexts();
      check('14.7', `edit page: the ${role.toUpperCase()} plan's limit names the plan above it (${view} ${theme})`, s.status === 'DRAFT' && want.test(t) && !not.test(up.join(' ')) && up.length === 1, `${(t.match(/You're currently running.{0,220}/) || [t.slice(0, 300)])[0]} ; links: ${up.join(', ')}`); await pix(p, `plan-limit-edit-${tag}`, p.getByText(/currently running/).first()); await c.close();
    }
  });

  await step('14.8', 'trail XP: shown and paid', async () => {
    const stops = [0, 1, 2].map((n) => ({ id: `qa-tstop-${n}`, stopType: 'LANDMARK', stopName: ['Old Mill', 'Clock Tower', 'Boat House'][n], address: `${n + 1} River Walk`, latitude: 42.9634, longitude: -85.6681, baseXp: 3, order: n }));
    await db.treasureTrail.create({ data: { id: 'qa-ltrail', userId: 'qa-pro', organizerId: 'qa-org-pro', name: 'Lamp Post Trail', description: 'Three stops.', type: 'DISCOVERY', minStopsRequired: 3, isActive: true, isPublic: true, shareToken: 'qaltrail', stops: { create: stops } } });
    const c = await context('phone', 'light', 'trail', geo); const list = await open(c, '/trails'); await list.waitForTimeout(600); const card = ((await text(list)).match(/\+(\d+) XP/) || [])[1]; await pix(list, 'trail-list-phone-light');
    const p = await open(c, '/trails/qa-ltrail'); const est = Number(((await text(p)).match(/Est\. XP\s*\+(\d+)/) || [])[1]); await pix(p, 'trail-estimate-phone-light'); const x0 = await xp('trail');
    for (let n = 1; n <= 3; n++) { await p.getByRole('button', { name: 'Check In', exact: true }).first().click(); await p.waitForFunction((k) => (document.body.innerText.match(/✓ Checked in/g) || []).length >= k, n, { timeout: 15000 }).catch(() => {}); await p.waitForTimeout(700); }
    await p.reload(); await settle(p, 900); const got = (await xp('trail')) - x0, t = await text(p); const rows = (await db.pointsTransaction.findMany({ where: { userId: 'qa-trail' } })).map((r) => `${r.type} ${r.points}`);
    check('14.8', 'the XP on the trail and its card is what the member gets for finishing', est === got && est > 0 && (!card || Number(card) === est), `card ${card ? `+${card}` : 'no list card'} ; page +${est} ; paid ${got}: ${rows.join(' , ')} ; the finished page says ${(t.match(/[^\n]*\d+ XP[^\n]*/g) || []).slice(0, 3).join(' / ')}`); await shoot(p, 'trail-finished-phone-light', { full: false }); await c.close();
    const d = await context('desk', 'dark', 'new'); const q = await open(d, '/trails/qa-ltrail'); await pix(q, 'trail-estimate-desk-dark'); await d.close();
  });

  await step('14.9', 'an item without a photo', async () => {
    await item('qa-nophoto', 'Pine Blanket Chest', { photoUrls: [], price: 120, rarity: 'RARE', createdAt: new Date(Date.now() - 2 * DAY) });
    for (const [view, theme] of CONFIGS) {
      const tag = `${view}-${theme}`, c = await context(view, theme, 'payer'); const p = await c.newPage(); const bad = {}; const asked = []; p.on('request', (r) => { if (/\/api\/items\/qa-nophoto$/.test(r.url())) asked.push(r.url()); });
      for (const [n, u] of [['item', '/items/qa-nophoto'], ['search', '/search?q=blanket&tab=items'], ['search-all', '/search?q=blanket'], ['rare-finds', '/shopper/rare-finds']]) {
        await open(c, u, { page: p }); await p.waitForTimeout(700); const broken = await p.evaluate(() => [...document.querySelectorAll('main img, .min-h-screen img')].filter((i) => i.offsetParent && i.complete && i.naturalWidth === 0).map((i) => i.alt || i.src)); if (broken.length || !(await text(p)).includes('Pine Blanket Chest')) bad[n] = broken.length ? broken : 'item not on the page'; await pix(p, `no-photo-${n}-${tag}`, n === 'item' ? undefined : p.getByText('Pine Blanket Chest').first());
        if (n === 'item') check('14.9', `the item page says "No photo" in place of an empty box, and is asked for once (${tag})`, /No photo/.test(await text(p)) && asked.length <= 1, `${asked.length} requests ; ${flat((await text(p)).slice(60, 300))}`);
      }
      check('14.9', `no empty picture box on the item page, in search and in Rare Finds (${tag})`, !Object.keys(bad).length, JSON.stringify(bad)); await c.close();
    }
  });

  await step('14.10', 'signed out in another tab: the name goes and member pages lead to sign-in', async () => {
    const who = { new: ['/profile', '/shopper/bounties/submissions', '/shopper/pay-request/qa-none', '/shopper/dashboard', '/shopper/favorites', '/shopper/wishlist', '/shopper/holds', '/shopper/history', '/shopper/notify-me', '/shopper/saved-searches', '/shopper/loot-legend', '/shopper/referrals', '/notifications', '/settings', '/messages'], pro: ['/organizer/dashboard', '/organizer/sales', '/organizer/discount-rules', `/organizer/plan/${MAIN}`, `/organizer/settlement/${MAIN}`, '/organizer/subscription', `/organizer/trails/${MAIN}`, '/organizer/holds', `/organizer/line-queue/${MAIN}`, '/organizer/line-queue', `/organizer/edit-sale/${MAIN}`, '/organizer/edit-item/qa-lamp', '/organizer/settings', '/organizer/pos'] };
    for (const [role, pages] of Object.entries(who)) for (const [view, theme] of role === 'new' ? [['desk', 'light'], ['phone', 'dark']] : [['desk', 'dark']]) {
      const name = { new: 'Nora New', pro: 'Olive Pro' }[role];
      // each member page as a visitor
      const v = await context(view, theme); const p = await v.newPage(); const res = {};
      for (const u of pages) { await open(v, u, { page: p }); await p.waitForURL(/\/login/, { timeout: 5000 }).catch(() => {}); const t = await text(p); const form = /\/login/.test(p.url()) && (await p.locator('input[type="email"]').first().waitFor({ timeout: 8000 }).then(() => true, () => false)); if (/\/login/.test(p.url()) && !form) await pix(p, `empty-sign-in-${u.replace(/\W+/g, '-').slice(1, 40)}-${view}-${theme}`); res[u] = form ? 'sign-in' : /\/login/.test(p.url()) ? 'the sign-in address with an empty page' : `${short(p)}: ${flat(t.replace(/^[\s\S]*?Sign In/, '')).slice(0, 110)}`; }
      const stay = Object.entries(res).filter(([, r]) => r !== 'sign-in'); const dead = stay.filter(([, r]) => /empty page/.test(r) || !/log ?in|sign ?in/i.test(r));
      check('14.10', `${name}'s pages opened signed out lead to sign-in (${view} ${theme})`, !dead.length, stay.map(([u, r]) => `${u} -> ${r}`).join(' ; ') || 'all'); await v.close();
    }
    // the open tab itself
    for (const [view, theme] of CONFIGS) { const { ctx, page } = await signIn('new', view, theme); await open(ctx, '/pricing', { page }); const other = await open(ctx, '/faq'); const before = await page.evaluate(() => document.querySelectorAll('button[aria-label^="User menu"]').length);
      const menu = other.locator('button[aria-label^="User menu"]:visible').first(); const out = other.locator('button:visible').filter({ hasText: /^\s*(Logout|Log out|Sign out)\s*$/i }).first(); if (!(await menu.count())) { await other.getByRole('button', { name: /menu/i }).first().click(); await other.waitForTimeout(500); } for (let i = 0; i < 5 && !(await out.count()); i++) { await menu.click().catch(() => {}); await other.waitForTimeout(500); } await out.click(); await other.waitForURL(/login/, { timeout: 15000 }); await page.bringToFront(); await page.waitForTimeout(2500);
      const h = await page.evaluate(() => ({ menus: document.querySelectorAll('button[aria-label^="User menu"]').length, name: /Nora New/.test(document.body.innerText) })); check('14.10', `the tab left open no longer shows the member (${view} ${theme})`, before > 0 && h.menus === 0 && !h.name, `${JSON.stringify(h)} ; before ${before}`); await pix(page, `other-tab-after-sign-out-${view}-${theme}`);
      await page.evaluate(() => window.next.router.push('/shopper/wishlist')); await page.waitForURL(/login/, { timeout: 9000 }).catch(() => {}); check('14.10', `and the next member page from it asks to sign in (${view} ${theme})`, /\/login/.test(page.url()), short(page)); await ctx.close(); }
  });
});
