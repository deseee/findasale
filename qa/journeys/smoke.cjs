const { signIn, shoot, check, step, main, text } = require('../lib.cjs');
main(async () => {
  for (const role of ['new', 'ranger', 'sage', 'payer', 'gm', 'gmpay', 'gmtrial', 'gmfraud', 'pro', 'simpleup', 'simple', 'team', 'admin']) {
    await step('S1', `sign in as ${role}`, async () => {
      const { ctx, page } = await signIn(role);
      check('S1', `sign in as ${role}`, true, page.url(), await shoot(page, `signin-${role}-desk-light`, { full: false }));
      await ctx.close();
    });
  }
});
