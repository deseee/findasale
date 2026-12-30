// Every admin page, and the free plan's view of some organizer pages.
const L = require('../lib.cjs');
const { walk, furnish, MAIN } = require('../walk.cjs');
L.main(async () => {
  await furnish();
  for (const r of ['admin', 'simple']) await L.step('W-setup', `sign in ${r}`, async () => { const { ctx } = await L.signIn(r); await ctx.close(); });
  await walk('admin', [['admin', ['/admin', '/admin/ab-tests', '/admin/activation-nudges', '/admin/ai-usage', '/admin/bid-review', '/admin/broadcast', '/admin/claims', '/admin/connect-bank-fingerprints', '/admin/creator-commissions', '/admin/creators', '/admin/demand-signals', '/admin/disputes', '/admin/encyclopedia', '/admin/feature-flags', '/admin/feedback', '/admin/fraud-signals', '/admin/invites', '/admin/items', '/admin/marketplace-review-backlog', '/admin/organizer-confidence', '/admin/outreach-opens', '/admin/purchases', '/admin/quarantine', '/admin/recruit', '/admin/referral-fraud-signals', '/admin/reports', '/admin/sales', '/admin/scrape-pool', '/admin/scraper', '/admin/signup-funnel', '/admin/social-accounts', '/admin/users', '/admin/users/qa-payer', '/admin/verification', '/admin/video-pipeline', '/admin/waitlist', '/admin/xp-velocity']], ['simple', ['/organizer/dashboard', '/organizer/insights', '/organizer/brand-kit', '/organizer/line-queue', '/organizer/subscription']]]);
});
