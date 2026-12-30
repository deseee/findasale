// Every shopper page, at both widths and in both themes.
const L = require('../lib.cjs');
const { walk, furnish, MAIN } = require('../walk.cjs');
L.main(async () => {
  await furnish();
  for (const r of ['payer', 'new']) await L.step('W-setup', `sign in ${r}`, async () => { const { ctx } = await L.signIn(r); await ctx.close(); });
  await walk('shopper', [['payer', [ '/shopper/dashboard', '/profile', '/settings', '/notifications', '/messages', '/messages/qa-conv', '/wishlists', '/wishlist', '/referral-dashboard', '/coupons', '/shopper/achievements', '/shopper/appraisals', '/shopper/bids', '/shopper/bounties', '/shopper/bounties/submissions', '/shopper/cart', '/shopper/collection', '/shopper/collections', '/shopper/crews', '/shopper/curio', '/shopper/early-access-cache', '/shopper/early-access-cache/items', '/shopper/explorer-passport', '/shopper/explorer-profile', '/shopper/favorites', '/shopper/guild-primer', '/shopper/hall-of-fame', '/shopper/haul-posts', '/shopper/haul-posts/create', '/shopper/history', '/shopper/holds', '/shopper/hunt-pass', '/shopper/league', '/shopper/loot-legend', '/shopper/loyalty', '/shopper/notify-me', '/shopper/profile/qa-gm', '/shopper/ranks', '/shopper/rare-finds', '/shopper/referrals', '/shopper/reputation', '/shopper/saved-searches', '/shopper/trades', '/shopper/trails', '/shopper/trails/create', '/shopper/wishlist', '/shoppers/qa-gm', '/purchases/qa-buy-1', '/haul']]]);
});
