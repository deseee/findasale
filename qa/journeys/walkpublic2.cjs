// The other pages a visitor can open, at both widths and in both themes.
const L = require('../lib.cjs');
const { walk, furnish, MAIN } = require('../walk.cjs');
L.main(async () => {
  await furnish();
  for (const r of []) await L.step('W-setup', `sign in ${r}`, async () => { const { ctx } = await L.signIn(r); await ctx.close(); });
  await walk('public2', [['', ['/about', '/contact', '/support', '/surprise-me', '/trails', '/trails/qa-wtrail', '/calendar', '/encyclopedia', '/inspiration', '/feed', '/clearance', '/challenges', ['/condition-guide', { to: /faq/ }], ['/city-heat-index', { to: /cities/ }], '/sale-index', '/ai-score', '/neighborhoods/downtown', '/companies/grand-rapids-mi', '/plan', '/consign/qa-olive-pro', '/terms', '/privacy', '/return-policy', '/security-notice', '/dmca', '/do-not-sell', '/unsubscribe', [`/sales/${MAIN}/checkin`, { to: /login/ }], ['/refer/QAPAYER', { to: /register/ }], '/tags/furniture', ['/age-verify', { to: /login/ }]]]]);
});
