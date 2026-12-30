// The main pages a visitor can open, at both widths and in both themes.
const L = require('../lib.cjs');
const { walk, furnish, MAIN } = require('../walk.cjs');
L.main(async () => {
  await furnish();
  for (const r of []) await L.step('W-setup', `sign in ${r}`, async () => { const { ctx } = await L.signIn(r); await ctx.close(); });
  await walk('public1', [['', ['/', '/search', '/search?q=good', '/search?q=good&tab=items', '/map', '/trending', `/sales/${MAIN}`, '/items/qa-lamp', '/items/qa-nophoto', '/categories', '/categories/furniture', '/cities', '/city/grand-rapids-mi', '/city/grand-rapids-mi/estate-sales', '/this-weekend/grand-rapids-mi', '/guides', '/guides/achievements', '/guide', '/faq', '/pricing', '/blog', '/blog/ai-estate-sale-cataloging-what-actually-matters', '/login', '/register', '/forgot-password', '/organizers/cqaorganizer000000000000', '/leaderboard', ]]]);
});
