// XP for a friend's purchase: only once it has stood for 14 days, once, and never for a refunded one. The friend signs up
// through the real route with the referrer's code; the purchases are rows in the test database whose dates are moved back,
// and qa/rules.ts runs the product's own code for a paid purchase, a refund and the daily jobs.
const path = require('path');
const { spawn } = require('child_process');
const L = require('../lib.cjs');
const { db, H, BASE, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call, pix, readable, overflow } = L;
const DAY = 24 * H, MAIN = 'cqamain000000000000000000';
const flat = (s) => String(s).replace(/\s*\n+\s*/g, ' | ');
let child, n = 0; const waiting = {};
const start = () => new Promise((ok) => {
  child = spawn('npx', ['tsx', path.resolve('qa/rules.ts')], { cwd: path.resolve('packages/backend'), env: { ...process.env, NODE_ENV: 'development', QA_ROOT: path.resolve('.'), NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${path.resolve('qa/outside.cjs')}` }, stdio: ['pipe', 'pipe', 'inherit'] });
  waiting[0] = ok; let rest = '';
  child.stdout.on('data', (d) => { rest += d; const lines = rest.split('\n'); rest = lines.pop(); for (const l of lines) { const m = /^@@DONE (\d+) ?(.*)/.exec(l); if (m) { if (m[2]) console.log('RULES ERROR', m[2]); waiting[m[1]]?.(m[2]); delete waiting[m[1]]; } } });
});
const run = (what, ids = []) => new Promise((ok) => { n += 1; waiting[n] = ok; child.stdin.write(JSON.stringify([n, what, ids]) + '\n'); });
const user = (id) => db.user.findUnique({ where: { id }, select: { guildXp: true, lifetimeXpEarned: true, explorerRank: true, createdAt: true } });
const PURCHASE_TYPES = ['REFERRAL_TRANCHE_C', 'REFERRAL_TRANCHE_D', 'REFERRAL_FIRST_PURCHASE', 'ORGANIZER_REFERRAL_PURCHASE'];
const ledger = async (id, from = [...PURCHASE_TYPES, 'REFUND_XP_CLAWBACK', 'PARTIAL_REFUND_XP_CLAWBACK']) => (await db.pointsTransaction.findMany({ where: { userId: id, type: { in: from } }, orderBy: { createdAt: 'asc' } })).map((r) => `${r.type.replace('REFERRAL_', '')} ${r.points}`);
const buy = (id, userId, daysAgo = 0, x = {}) => db.purchase.create({ data: { id, userId, saleId: MAIN, amount: 40, status: 'PAID', processor: 'SQUARE', squarePaymentId: `QaPay_${id}`, createdAt: new Date(Date.now() - daysAgo * DAY), ...x } });
const age = (id, days) => db.purchase.update({ where: { id }, data: { createdAt: new Date(Date.now() - days * DAY) } });
const notices = (userId) => db.notification.findMany({ where: { userId, type: 'RANK_CHANGED' }, orderBy: { createdAt: 'asc' } });
const refund = async (id, part) => { const p = await db.purchase.update({ where: { id }, data: part ? { refundedAmount: part, refundedAt: new Date() } : { status: 'REFUNDED', refundedAmount: 40, refundedAt: new Date() } }); await run('refunded', [id]); return p; };

main(async () => {
  const { password } = await db.user.findUnique({ where: { id: 'qa-new' }, select: { password: true } });
  const member = (key, name, x = {}) => db.user.create({ data: { id: `qa-${key}`, email: `qa-${key}@example.com`, name, password, emailVerified: true, emailVerifiedAt: new Date(), ageVerifiedAt: new Date(), referralCode: `QA${key.toUpperCase()}`, createdAt: new Date(Date.now() - 90 * DAY), ...x } });
  await member('ref', 'Rhea Referrer'); await member('farm', 'Fay Farmer', { huntPassActive: true, huntPassExpiry: new Date(Date.now() + 300 * DAY) });
  await start();
  let friend;

  await step('16.1', 'a friend signs up with the code', async () => {
    const c = await context('phone', 'light'); const p = await open(c, '/refer/QAREF'); await p.waitForURL(/register/, { timeout: 15000 }).catch(() => {}); await settle(p, 900); const at = p.url().replace(BASE, ''); const r = { status: 'form' };
    for (const [name, value] of [['name', 'Pia Pal'], ['email', 'qa-pal@example.com'], ['dateOfBirth', '1980-05-05'], ['password', L.PASSWORD], ['confirmPassword', L.PASSWORD]]) await p.locator(`[name="${name}"]`).fill(value);
    for (const box of await p.locator('form input[type="checkbox"]:visible').all()) await box.check().catch(() => {});
    await pix(p, 'friend-signs-up-phone-light', 'form button[type="submit"]'); await p.locator('form button[type="submit"]').first().click(); await p.waitForURL((u) => !u.pathname.startsWith('/register'), { timeout: 25000 }).catch(() => {}); await p.waitForTimeout(1500); r.data = `${p.url().replace(BASE, '')} ; ${flat(await text(p)).slice(0, 200)}`; await c.close();
    friend = await db.user.findUnique({ where: { email: 'qa-pal@example.com' } }); const rw = friend && (await db.referralReward.findFirst({ where: { referredUserId: friend.id } })), tr = friend && (await db.referralTranche.findFirst({ where: { referredUserId: friend.id } }));
    check('16.1', 'the friend, the reward and the steps that wait are there', !!friend && !!rw && !!tr, `${at} ; ${r.status} ${JSON.stringify(r.data).replace(/ey[\w.-]+/g, '~').slice(0, 200)} ; reward ${!!rw} ; tranche ${!!tr} ; ${(await db.pointsTransaction.findMany({ where: { userId: 'qa-ref' } })).map((x) => `${x.type} ${x.points}`).join(', ')}`);
    if (!friend) friend = await member('pal', 'Pia Pal'); else friend = await db.user.update({ where: { id: friend.id }, data: { createdAt: new Date(Date.now() - 40 * DAY), emailVerified: true } });
    if (!rw) await db.referralReward.create({ data: { referrerId: 'qa-ref', referredUserId: friend.id, rewardType: 'POINTS', rewardValue: 500 } }); if (!tr) await db.referralTranche.create({ data: { referrerId: 'qa-ref', referredUserId: friend.id } });
    const s = await signIn('ref'); await s.ctx.close();
  });
  const claim = async (times = 1) => { const c = await context('desk', 'light', 'ref'); const p = await open(c, '/faq'); const id = (await db.referralReward.findFirst({ where: { referredUserId: friend.id } })).id; const all = await Promise.all(Array.from({ length: times }, () => call(p, 'POST', `/referrals/claim/${id}`))); await c.close(); return times === 1 ? all[0] : all; };
  const pages = async (tag, want) => { for (const [view, theme] of CONFIGS) { const c = await context(view, theme, 'ref'); const p = await c.newPage(); for (const u of ['/shopper/referrals', '/referral-dashboard']) { await open(c, u, { page: p }); const t = flat(await text(p)); const num = (label) => Number((t.match(new RegExp(`(\\d+) \\| ${label}`, 'i')) || [])[1]); const got = [num('Friends Joined'), num('Purchase Bonuses Paid'), num('No Purchase Bonus Yet')];
    check('16.2', `${u} counts right ${tag} and names the 14 days (${view} ${theme})`, got.join() === want.join() && /500 XP for their first purchase of \$1 or more paid by card at a sale you don't run\. It is added about 14 days after the purchase, if it was not refunded/.test(t.replace(/ \| /g, ' ')) && /20 XP when a friend signs up with your link, up to 100 XP a month/.test(t.replace(/ \| /g, ' ')) && !/50 points|make a purchase\./.test(t) && !(await overflow(p)), `joined, paid, waiting: ${got.join(', ')}, wanted ${want.join(', ')}`); await shoot(p, `referrals-${u === '/referral-dashboard' ? 'dashboard' : 'page'}-${tag.replace(/ /g, '-')}-${view}-${theme}`, { full: false }); if (/before/.test(tag)) await readable(p, '16.2', `${u} is readable (${view} ${theme})`, 'main'); } await c.close(); } };

  await step('16.3', 'the 14 days', async () => {
    const x0 = (await user('qa-ref')).guildXp; const got = async () => (await user('qa-ref')).guildXp - x0;
    const a0 = await claim(); check('16.3', 'before any purchase the claim says what is missing', a0.status === 409 && a0.data?.state === 'NO_PURCHASE', JSON.stringify(a0));
    await buy('qa-r1', friend.id); await run('paid', ['qa-r1']); await run('jobs'); const a = await claim();
    check('16.3', 'on the day of the purchase nothing is paid, and the claim says why', (await got()) === 0 && a.status === 409 && a.data?.state === 'SETTLING' && /added on its own once the purchase is 14 days old and was not refunded/.test(a.data.message), `XP +${await got()} ; ${JSON.stringify(a)}`);
    await pages('before the bonus', [1, 0, 1]);
    await age('qa-r1', 13.95); await run('jobs'); const b = await claim(); check('16.3', 'an hour before the 14 days are over still nothing', (await got()) === 0 && b.data?.state === 'SETTLING', `XP +${await got()} ; ${(await ledger('qa-ref')).join(', ')}`);
    await age('qa-r1', 14.01); await run('jobsTwiceAtOnce'); const c = await claim(3); await run('jobs'); await run('jobs');
    check('16.3', 'after 14 days the daily jobs pay 500 and 150, once, also when they run twice at once and the claim is pressed too', (await got()) === 650 && (await ledger('qa-ref')).sort().join() === 'FIRST_PURCHASE 500,TRANCHE_C 150' && c.every((r) => r.status !== 200), `XP +${await got()} ; ${(await ledger('qa-ref')).join(', ')} ; claims ${c.map((r) => `${r.status} ${r.data?.state}`).join(', ')}`);
    await pages('after the bonus', [1, 1, 0]);
    await buy('qa-r2', friend.id, 5); await run('paid', ['qa-r2']); await run('jobs'); const early = await got(); await age('qa-r2', 15); await run('jobs'); await run('jobs'); check('16.3', 'a second purchase pays its 100 after its own 14 days, once', early === 650 && (await got()) === 750, `+${early} then +${await got()}`);
    await refund('qa-r1', 10); await run('jobs'); check('16.3', 'a refund of a part of it leaves the referral bonus', (await got()) === 750, `+${await got()}`);
    await refund('qa-r1'); await refund('qa-r1'); const r = await got(); await run('jobs'); await run('jobs'); const after = await got();
    check('16.3', 'a full refund afterwards takes it back, once', r === 100, `+${r} ; ${(await ledger('qa-ref')).join(', ')}`);
    check('16.3', 'the other purchase that still stands earns at most one first purchase and never both steps again', after <= 750 && (await ledger('qa-ref', ['REFERRAL_FIRST_PURCHASE'])).length <= 2, `+${after} ; ${(await ledger('qa-ref')).join(', ')}`);
    await refund('qa-r2'); await run('jobs'); check('16.3', 'both refunded: nothing of it is left', (await got()) === 0, `+${await got()} ; ${(await ledger('qa-ref')).join(', ')}`);
  });

  await step('16.4', 'refunded before the 14 days are over', async () => {
    const x0 = (await user('qa-ref')).guildXp; const cases = { 'refunded whole on day 10': [undefined, 'REFUNDED'], 'refunded but for 99 cents': [39.01], 'in a dispute': ['dispute'] }; const out = {};
    for (const [i, [name, [part]]] of Object.entries(cases).entries()) { const f = await member(`early${i}`, `Early Friend ${i}`); await db.referralReward.create({ data: { referrerId: 'qa-ref', referredUserId: f.id, rewardType: 'POINTS', rewardValue: 500 } }); await db.referralTranche.create({ data: { referrerId: 'qa-ref', referredUserId: f.id } }); const id = `qa-e${i}`; await buy(id, f.id); await run('paid', [id]); await run('jobs'); await age(id, 10); if (part === 'dispute') await db.purchase.update({ where: { id }, data: { status: 'DISPUTED' } }); else await refund(id, part); await age(id, 30); await run('jobs'); await run('jobs'); out[name] = (await user('qa-ref')).guildXp - x0; }
    check('16.4', 'none of them ever pays the referrer', Object.values(out).every((v) => v === 0), JSON.stringify(out));
    const cash = await member('cashpal', 'Cash Pal'); await db.referralReward.create({ data: { referrerId: 'qa-ref', referredUserId: cash.id, rewardType: 'POINTS', rewardValue: 500 } }); await buy('qa-cash', cash.id, 20, { squarePaymentId: 'cash_qa_9' }); await run('jobs'); check('16.4', 'nor does a cash sale typed in by hand', (await user('qa-ref')).guildXp === x0, `${(await user('qa-ref')).guildXp - x0}`);
  });

  await step('16.5', 'the farmer: 40 friends, three card payments each, all refunded', async () => {
    const friends = Array.from({ length: 40 }, (_, i) => `qa-ff${i}`);
    await db.user.createMany({ data: friends.map((id, i) => ({ id, email: `${id}@example.com`, name: `Farm Friend ${i}`, password, emailVerified: true, referralCode: `QAFF${i}`, createdAt: new Date(Date.now() - 60 * DAY) })) });
    await db.referral.createMany({ data: friends.map((id) => ({ referrerId: 'qa-farm', referredUserId: id })) }).catch((e) => console.log('no referral rows', e.message.split('\n').pop()));
    await db.referralReward.createMany({ data: friends.map((id) => ({ referrerId: 'qa-farm', referredUserId: id, rewardType: 'POINTS', rewardValue: 500 })) }); await db.referralTranche.createMany({ data: friends.map((id) => ({ referrerId: 'qa-farm', referredUserId: id })) });
    const ids = []; for (const f of friends) for (let k = 0; k < 3; k++) { ids.push(`${f}-b${k}`); await buy(`${f}-b${k}`, f, 0, { amount: 40 }); } for (let k = 0; k < 20; k++) { ids.push(`qa-farm-b${k}`); await buy(`qa-farm-b${k}`, 'qa-farm', 0); }
    await run('paid', ids); let peak = 0; const seen = async (day) => { const u = await user('qa-farm'); peak = Math.max(peak, u.guildXp, u.lifetimeXpEarned); console.log('farmer', day, JSON.stringify(u)); return u; };
    await seen('day 0'); for (const d of [1, 7, 13.9]) { await db.purchase.updateMany({ where: { id: { in: ids } }, data: { createdAt: new Date(Date.now() - d * DAY) } }); await run('jobs'); await seen(`day ${d}`); }
    for (const [i, id] of ids.entries()) await refund(id, i % 2 ? 39.01 : undefined); await db.purchase.updateMany({ where: { id: { in: ids } }, data: { createdAt: new Date(Date.now() - 20 * DAY) } }); await run('jobs'); await run('jobs'); const u = await seen('refunded, day 20'); const s = await signIn('farm'); const p = await open(s.ctx, '/shopper/ranks'); await shoot(p, 'farmer-rank-desk-light', { full: false }); await s.ctx.close();
    check('16.5', 'the farmer stays far below Grandmaster (12,000), at the peak and at the end', peak < 2000 && u.explorerRank !== 'GRANDMASTER' && u.guildXp <= 50, `peak ${peak} XP ; at the end ${JSON.stringify({ ...u, createdAt: undefined })}`);
    // The same people, who wait for the bonus first and refund afterwards. This farmer also pays for a Hunt Pass: that one stays.
    const pass = () => db.user.findUnique({ where: { id: 'qa-farm' }, select: { huntPassActive: true, huntPassExpiry: true, huntPassBillingProcessor: true, huntPassCancelAtPeriodEnd: true } }); const pass0 = JSON.stringify(await pass());
    const again = []; for (const f of friends) { again.push(`${f}-c`); await buy(`${f}-c`, f, 15); } await run('paid', again); await run('jobs'); const rich = await seen('waited 15 days'); for (const id of again) await refund(id); const end = await seen('and refunded then'); const told = await notices('qa-farm');
    check('16.5', 'who waits 15 days, is paid and then refunds everything ends below Grandmaster, with the XP gone', rich.explorerRank === 'GRANDMASTER' && end.explorerRank === 'INITIATE' && end.guildXp <= 50, `${rich.lifetimeXpEarned} XP, ${rich.explorerRank} ; after all refunds ${end.guildXp} XP, ${end.explorerRank}`);
    check('16.5', 'a Hunt Pass that is paid for is untouched, and no notice says it ended', pass0 === JSON.stringify(await pass()) && !told.some((x) => /Hunt Pass/.test(x.body)), `${pass0} ; ${told.map((x) => `${x.title} / ${x.body}`).join(' ; ')}`);
    const q = await context('phone', 'light', 'farm'); const hp = await open(q, '/shopper/hunt-pass'); const ht = await text(hp); check('16.5', 'the Hunt Pass page still shows that paid pass, and not one included with the rank', /Hunt Pass Active/.test(ht) && !/Included with Grandmaster/.test(ht), flat(ht).slice(0, 300)); await pix(hp, 'rank-back-paid-pass-kept-phone-light'); await q.close();
  });

  // Somebody without a paid pass: the pass came with the rank and has to go with it.
  await step('16.7', 'the farmer without a paid pass', async () => {
    await member('wait', 'Walt Waiter'); const friends = Array.from({ length: 24 }, (_, i) => `qa-wf${i}`); await db.user.createMany({ data: friends.map((id, i) => ({ id, email: `${id}@example.com`, name: `Wait Friend ${i}`, password, emailVerified: true, referralCode: `QAWF${i}`, createdAt: new Date(Date.now() - 60 * DAY) })) });
    await db.referralReward.createMany({ data: friends.map((id) => ({ referrerId: 'qa-wait', referredUserId: id, rewardType: 'POINTS', rewardValue: 500 })) }); await db.referralTranche.createMany({ data: friends.map((id) => ({ referrerId: 'qa-wait', referredUserId: id })) });
    const ids = friends.map((f) => `${f}-w`); for (const [i, id] of ids.entries()) await buy(id, friends[i], 15); await run('paid', ids); await run('jobs'); const rich = await user('qa-wait'); const s = await signIn('wait'); await s.ctx.close();
    const look = async (tag, gm) => { for (const [view, theme] of CONFIGS) { const c = await context(view, theme, 'wait'); const p = await open(c, '/shopper/hunt-pass'); const t = await text(p); check('16.7', `${tag}: the Hunt Pass page ${gm ? 'says it is included' : 'sells the pass again'} (${view} ${theme})`, gm ? /Included with Grandmaster/.test(t) : !/Included with Grandmaster|Hunt Pass Active/.test(t) && /Upgrade to Hunt Pass/.test(t), flat(t).slice(0, 260)); await shoot(p, `rank-back-hunt-pass-${gm ? 'before' : 'after'}-${view}-${theme}`, { full: false });
      await open(c, '/shopper/ranks', { page: p }); const r = flat(await text(p)); check('16.7', `${tag}: the rank page ${gm ? 'shows Grandmaster' : 'shows the lower rank'} (${view} ${theme})`, gm ? /You've reached the top|You are here[^|]*\| *Grandmaster|Grandmaster/.test(r) : !/You've reached Grandmaster|max rank/i.test(r), r.slice(0, 420)); await shoot(p, `rank-back-ranks-${gm ? 'before' : 'after'}-${view}-${theme}`, { full: false });
      if (!gm) { await open(c, '/notifications', { page: p }); const n = flat(await text(p)); check('16.7', `the notice is on the notifications page and fits (${view} ${theme})`, /Your rank is now/.test(n) && !(await overflow(p)), n.slice(0, 700)); await shoot(p, `rank-back-notices-${view}-${theme}`, { full: false, at: p.getByText(/Your rank is now/).first() }); await readable(p, '16.7', `and it is readable (${view} ${theme})`, 'main'); } await c.close(); } };
    check('16.7', 'after 15 days the member is Grandmaster', rich.explorerRank === 'GRANDMASTER', JSON.stringify(rich)); await look('while paid', true); const before = await notices('qa-wait');
    await db.purchase.updateMany({ where: { id: { in: ids } }, data: { status: 'REFUNDED', refundedAmount: 40, refundedAt: new Date() } }); await run('refundedAtOnce', ids); await run('refunded', ids); const end = await user('qa-wait'); const told = await notices('qa-wait');
    check('16.7', 'all refunded at the same moment: below Grandmaster, no XP left of it', end.explorerRank === 'INITIATE' && end.guildXp <= 50, JSON.stringify(end));
    check('16.7', 'one notice says that the free Hunt Pass ended', told.filter((x) => /Hunt Pass that came with Grandmaster ended/.test(x.body)).length === 1, `${told.length} notices ; ${told.map((x) => `${x.title} / ${x.body}`).join(' ; ')}`);
    check('16.7', 'one plain notice for the member in all', told.length === 1, `${told.length}: ${told.map((x) => x.title).join(' ; ')}`); await look('after the refunds', false);
    await run('jobs'); await run('jobs'); const later = await user('qa-wait'); check('16.7', 'the daily jobs and the pages the member opened do not bring the rank back', later.explorerRank === end.explorerRank && (await notices('qa-wait')).length === told.length, `${JSON.stringify(later)} ; before the refunds ${before.length} such notices`);
    const c = await context('desk', 'light', 'wait'); const p = await open(c, '/faq'); const hall = flat(await text(await open(c, '/shopper/hall-of-fame', { page: p }))); check('16.7', 'the Hall of Fame does not list the member', !/Walt W/.test(hall), hall.slice(0, 300)); await c.close();
  });

  await step('16.8', 'who keeps the rank', async () => {
    const gone = async (id, uid, x = {}) => { await buy(id, uid, 5, x); await run('paid', [id]); const got = (await db.pointsTransaction.findMany({ where: { purchaseId: id, userId: uid } })).reduce((a, r) => a + r.points, 0); const mid = await user(uid); await refund(id); return { got, mid, end: await user(uid), told: await notices(uid) }; };
    // Really earned, then spent in the shop for coupons.
    await member('spend', 'Sally Spender', { guildXp: 12100, lifetimeXpEarned: 12100, explorerRank: 'GRANDMASTER' }); const s = await signIn('spend'); await open(s.ctx, '/coupons', { page: s.page }); const said = []; for (const tier of ['FIVE_OFF_FIFTY', 'FIVE_OFF_FIFTY', 'DOLLAR_OFF_TEN']) { const r = await call(s.page, 'POST', '/coupons/generate-from-xp', { tier }); said.push(r.status); } const spent = await user('qa-spend');
    check('16.8', 'spending XP on coupons keeps Grandmaster', spent.guildXp < 12000 && spent.explorerRank === 'GRANDMASTER', `${said.join()} ; ${JSON.stringify(spent)}`); const a = await gone('qa-sp1', 'qa-spend'); await open(s.ctx, '/shopper/hunt-pass', { page: s.page }); check('16.8', 'and so does a refund afterwards: the rest was really earned', a.got > 0 && a.end.explorerRank === 'GRANDMASTER' && !a.told.length && /Included with Grandmaster/.test(await text(s.page)), `purchase +${a.got} ; ${JSON.stringify(a.end)} ; ${a.told.length} notices`); await pix(s.page, 'rank-kept-after-spending-desk-light'); await s.ctx.close();
    // An older member: the rank is stored, the XP shown today never explained it.
    await member('old', 'Olga Older', { guildXp: 2400, lifetimeXpEarned: 2400, explorerRank: 'GRANDMASTER' }); const b = await gone('qa-ol1', 'qa-old'); check('16.8', 'an older member with a higher stored rank keeps it after a refund', b.got > 0 && b.end.explorerRank === 'GRANDMASTER' && !b.told.length && b.end.guildXp <= 2400, `purchase +${b.got} ; ${JSON.stringify(b.end)}`);
    // The lifetime count starts in April; the ledger knows of more.
    await member('ledg', 'Lena Ledger', { guildXp: 1000, lifetimeXpEarned: 4990, explorerRank: 'SAGE' }); await db.pointsTransaction.create({ data: { userId: 'qa-ledg', type: 'PURCHASE', points: 9000, description: 'Before the count began', createdAt: new Date(Date.now() - 300 * DAY) } }); const d = await gone('qa-le1', 'qa-ledg'); check('16.8', 'a member whose earlier XP only the ledger knows keeps the rank', d.mid.lifetimeXpEarned >= 5000 && d.end.lifetimeXpEarned < 5000 && d.end.explorerRank === 'SAGE' && !d.told.length, `${JSON.stringify(d.mid)} ; ${JSON.stringify(d.end)}`);
    // A small step over the edge, once each way.
    await member('edge', 'Eddie Edge', { guildXp: 4990, lifetimeXpEarned: 4990, explorerRank: 'RANGER' }); const e = await gone('qa-ed1', 'qa-edge'); check('16.8', 'one refund of the purchase that reached the rank takes it back, with one notice', e.mid.explorerRank === 'SAGE' && e.end.explorerRank === 'RANGER' && e.told.length === 1, `${e.mid.explorerRank} then ${e.end.explorerRank} ; ${e.told.map((x) => `${x.title} / ${x.body}`).join(' ; ')}`);
    await member('disp', 'Dina Dispute', { guildXp: 11990, lifetimeXpEarned: 11990, explorerRank: 'SAGE' }); await buy('qa-di1', 'qa-disp', 5); await run('paid', ['qa-di1']); const m1 = await user('qa-disp'); await run('disputed', ['qa-di1']); const m2 = await user('qa-disp'); await run('won', ['qa-di1']); await run('won', ['qa-di1']); const m3 = await user('qa-disp'); const nd = await notices('qa-disp'); check('16.8', 'a dispute takes the rank, a won one brings it back, once', [m1, m2, m3].map((x) => x.explorerRank).join() === 'GRANDMASTER,SAGE,GRANDMASTER' && m3.guildXp === m1.guildXp && nd.length === 2, `${[m1, m2, m3].map((x) => `${x.explorerRank} ${x.guildXp}`).join(', ')} ; ${nd.map((x) => `${x.title} / ${x.body}`).join(' ; ')}`);
  });

  await step('16.6', 'a balance below zero', async () => {
    await db.user.update({ where: { id: 'qa-ref' }, data: { guildXp: -40 } });
    for (const [view, theme] of [['desk', 'light'], ['phone', 'dark']]) { const c = await context(view, theme, 'ref'); const p = await c.newPage(); const bad = {}; for (const u of ['/shopper/dashboard', '/profile', '/shopper/ranks', '/coupons', '/shopper/explorer-profile', '/leaderboard', '/shopper/referrals']) { await open(c, u, { page: p }); await p.waitForTimeout(500); const m = (await text(p)).match(/[^\n]*[-−]\s?40[^\n]*/); if (m) bad[u] = m[0].slice(0, 80); } check('16.6', `no page shows an XP balance below zero (${view} ${theme})`, !Object.keys(bad).length, JSON.stringify(bad)); await c.close(); }
  });
  child.stdin.end();
});
