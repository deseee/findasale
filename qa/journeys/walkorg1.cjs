// The main organizer pages, at both widths and in both themes.
const L = require('../lib.cjs');
const { walk, furnish, MAIN } = require('../walk.cjs');
L.main(async () => {
  await furnish();
  for (const r of ['pro']) await L.step('W-setup', `sign in ${r}`, async () => { const { ctx } = await L.signIn(r); await ctx.close(); });
  await walk('org1', [['pro', ['/organizer/dashboard', '/organizer/sales', '/organizer/create-sale', `/organizer/edit-sale/${MAIN}`, `/organizer/add-items/${MAIN}`, `/organizer/add-items/${MAIN}/review`, '/organizer/edit-item/qa-lamp', '/organizer/pos', '/organizer/settings', '/organizer/inventory', ['/organizer/item-library', { to: /inventory/ }], '/organizer/holds', '/organizer/orders', ['/organizer/messages', { to: /^\/messages/ }], '/organizer/line-queue', `/organizer/line-queue/${MAIN}`, `/organizer/print-kit/${MAIN}`, '/organizer/print-kit', '/organizer/qr-codes', `/organizer/sales/${MAIN}`, `/organizer/sales/${MAIN}/analytics`, `/organizer/sales/${MAIN}/flash-deals`, '/organizer/insights', '/organizer/earnings', '/organizer/payouts', '/organizer/subscription', ['/organizer/upgrade', { to: /pricing/ }], ['/organizer/pricing', { to: /pricing/ }], '/organizer/storefront/qa-olive-pro', ['/organizer/profile', { to: /organizer\/settings/ }], ['/organizer/reviews', { to: /reputation/ }], '/organizer/reputation', '/organizer/calendar', '/organizer/checklist', `/organizer/checklist/${MAIN}`, '/organizer/promote', `/organizer/promote/${MAIN}`, `/organizer/send-update/${MAIN}`, `/organizer/plan/${MAIN}`, `/organizer/settlement/${MAIN}`]]]);
});
