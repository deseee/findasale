// E. The rank cards: what is held is never shown as locked, and "XP to go" counts what was earned, not what is left.
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
const { db, CONFIGS, context, open, shoot, check, step, main, text, signIn } = L;
const NAMES = ['Initiate', 'Scout', 'Ranger', 'Sage', 'Grandmaster'], NEED = [0, 500, 2000, 5000, 12000];
// role: rank, XP left, XP earned. "fell" had XP taken back after reaching Ranger and keeps the rank.
const PEOPLE = { spent: ['Ranger', 120, 2500], gmspent: ['Grandmaster', 300, 12600], plain: ['Initiate', 0, 0], climb: ['Scout', 1300, 1300], fell: ['Ranger', 50, 1800] };
main(async () => {
  for (const r of Object.keys(PEOPLE)) await step('E0', `sign in ${r}`, async () => { const { ctx } = await signIn(r); check('E0', `shopper ${r} signs in`, true); await ctx.close(); });
  for (const [view, theme] of CONFIGS) for (const [role, [rank, left, earned]] of Object.entries(PEOPLE)) await step('E1', `ranks ${role} ${view}-${theme}`, async () => {
    const tag = `${role}-${view}-${theme}`, at = NAMES.indexOf(rank);
    const ctx = await context(view, theme, role), page = await open(ctx, '/shopper/ranks'); await page.waitForTimeout(800);
    const u = await db.user.findUnique({ where: { id: `qa-${role}` } }); console.log('IN THE DATABASE', role, u.explorerRank, u.guildXp, u.lifetimeXpEarned);
    const cards = await page.locator('div.border-l-4:has(h2)').evaluateAll((els) => els.map((e) => ({ name: e.querySelector('h2').innerText.trim(), text: e.innerText.replace(/\n+/g, ' | '), faded: Number(getComputedStyle(e).opacity) < 0.9 })));
    const shown = cards.filter((c) => NAMES.includes(c.name));
    const seen = shown.map((c) => `${c.name}: ${/Your rank/.test(c.text) ? 'own' : /You've unlocked this rank/.test(c.text) ? 'unlocked' : /Unlock at/.test(c.text) ? `locked, ${c.text.match(/([\d,]+) XP to go/)?.[1] ?? 'nothing said'} to go` : 'neither'}${c.faded ? ' (faded)' : ''}`);
    const want = NAMES.map((n, i) => `${n}: ${i === at ? 'own' : i < at ? 'unlocked' : `locked, ${(NEED[i] - earned).toLocaleString('en-US')} to go (faded)`}`);
    check('E1', `every card is right ${tag}`, W.same(seen, want), `shown ${seen.join(' ; ')}${W.same(seen, want) ? '' : ` ; wanted ${want.join(' ; ')}`}`);
    const own = shown[at]?.text || '';
    check('E2', `the own card doesn't say it is still to be unlocked ${tag}`, !/Unlock at|to go/.test(own), own.slice(0, 80));
    const body = await text(page);
    check('E3', `the balance box says what is left and the rank ${tag}`, new RegExp(`Your Guild XP balance\\s+${left.toLocaleString('en-US')} XP\\s+Current Rank: ${rank}`).test(body), body.match(/Your Guild XP[\s\S]{0,70}/)?.[0].replace(/\n+/g, ' | '));
    const hint = body.match(/Explorer Rank Benefits[\s\S]*?Your Guild XP/)?.[0].replace(/\n+/g, ' | ') || '';
    check('E4', `the line above it fits ${tag}`, !/NaN|undefined|-\d/.test(hint), hint.slice(0, 380));
    await shoot(page, `E1-ranks-top-${tag}`, { full: false });
    await L.pix(page, `E2-own-card-${tag}`, page.locator('div.border-l-4', { hasText: 'Your rank' }).first());
    if (at < 4) await L.pix(page, `E3-next-card-${tag}`, page.locator('div.border-l-4', { hasText: 'Unlock at' }).first());
    if (role === 'spent') { await open(ctx, '/shopper/dashboard', { page }); await page.waitForTimeout(800); await L.pix(page, `E5-dashboard-${tag}`); }
    await ctx.close();
  });
});
