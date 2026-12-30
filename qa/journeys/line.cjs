// The virtual line, end to end, with an organizer and several shoppers in their own browsers.
const L = require('../lib.cjs');
const { db, H, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, call } = L;
const geo = { geolocation: { latitude: 42.9634, longitude: -85.6681 }, permissions: ['geolocation'] };
const line = async (sale) => (await db.lineEntry.findMany({ where: { saleId: sale }, include: { user: { select: { name: true } } }, orderBy: { position: 'asc' } })).map((e) => `${e.user.name}#${e.position}:${e.status}`).join(', ');
const checkin = async (role, sale, view = 'phone', theme = 'light') => {
  const ctx = await context(view, theme, role, geo);
  const page = await open(ctx, `/sales/${sale}/checkin`);
  await page.waitForFunction(() => !/Checking you in/.test(document.body.innerText), null, { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(500);
  return { ctx, page, body: await text(page) };
};
const dialog = L.popup;
const card = (page) => page.locator('section[aria-label="Virtual line"]');

main(async () => {
  for (const r of ['pro', 'simpleup', 'simple', 'team', 'line1', 'line2', 'line3', 'line4', 'line5', 'line6', 'new']) await step('1-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });
  const org = await context('desk', 'light', 'pro');
  let op;

  await step('1.1', 'organizer reaches the line page from the menu page', async () => {
    op = await open(org, '/organizer/line-queue');
    await shoot(op, 'line-index-desk-light');
    const link = op.getByText('Maple Street Estate Sale').first();
    check('1.1', 'the line list page offers the sale', (await link.count()) > 0, (await text(op)).slice(0, 500));
    await link.click().catch(() => {});
    await settle(op);
    if (!/line-queue\/cqaline000000000000000000$/.test(op.url())) op = await open(org, '/organizer/line-queue/cqaline000000000000000000', { page: op });
    const body = await text(op);
    check('1.1', 'before Start Line the page says the line is not open', /The line is not open, so shoppers cannot join yet/.test(body) && /Tap Start Line to open it/.test(body), body.slice(0, 600), await shoot(op, 'line-before-start-desk-light'));
    { const ctx = await context('phone', 'dark', 'pro'); const p = await open(ctx, '/organizer/line-queue/cqaline000000000000000000'); await shoot(p, 'line-before-start-phone-dark'); await ctx.close(); }
    check('1.1', 'no Close Line button before start', (await op.getByRole('button', { name: 'Close Line' }).count()) === 0);
  });

  await step('1.2', 'sale page before start', async () => {
    const ctx = await context('phone', 'light', 'line3');
    const page = await open(ctx, '/sales/cqaline000000000000000000');
    check('1.2', 'no Join Line card before the line is open', (await card(page).count()) === 0, '', await shoot(page, 'sale-before-line-phone-light', { full: false }));
    const r = await call(page, 'POST', '/lines/cqaline000000000000000000/join');
    check('1.2', 'joining by request is refused before start', r.status === 400, JSON.stringify(r));
    await ctx.close();
  });

  await step('1.3', 'shoppers check in before Start Line', async () => {
    for (const r of ['line1', 'line2']) {
      const { ctx, page, body } = await checkin(r, 'cqaline000000000000000000');
      check('1.3', `${r} checks in before Start Line`, /Checked In!/.test(body) && !/in line/.test(body), body.slice(0, 200), await shoot(page, `checkin-before-start-${r}-phone-light`, { full: false }));
      await ctx.close();
    }
    for (const [r, theme] of [['pro', 'light'], ['team', 'dark']]) {
      const { ctx, page, body } = await checkin(r, 'cqaline000000000000000000', 'phone', theme);
      check('1.3', `${r} (runs this sale) checks in before Start Line`, /Checked In!/.test(body) && /You run this sale/.test(body) && !/in line/.test(body), body.slice(0, 220), await shoot(page, `checkin-own-${r}-phone-${theme}`, { full: false }));
      await ctx.close();
    }
    // The team member is also on the sale's text list: Start Line must leave them out both ways.
    await db.saleSubscriber.create({ data: { saleId: 'cqaline000000000000000000', userId: 'qa-team', phone: '+15555550100' } });
    check('1.3', 'no line places exist yet', (await line('cqaline000000000000000000')) === '', await line('cqaline000000000000000000'));
  });

  await step('1.4', 'Start Line with the confirm dialog', async () => {
    await op.getByRole('button', { name: 'Start Line' }).first().click();
    await op.waitForTimeout(400);
    const d = await dialog(op).innerText().catch(() => '');
    check('1.4', 'confirm dialog explains what Start Line does', /Start the line\?/.test(d) && /Nobody already in line is moved or removed/.test(d), d, await shoot(op, 'line-start-dialog-desk-light', { full: false }));
    await dialog(op).getByRole('button', { name: 'Cancel' }).click();
    await op.waitForTimeout(300);
    check('1.4', 'Cancel leaves the line closed', (await db.smsSendLog.count({ where: { saleId: 'cqaline000000000000000000', message: '[line] open' } })) === 0);
    await op.getByRole('button', { name: 'Start Line' }).first().click();
    await op.waitForTimeout(300);
    await dialog(op).getByRole('button', { name: 'Start Line' }).click();
    await settle(op, 1200);
    const body = await text(op);
    const l = await line('cqaline000000000000000000');
    check('1.4', 'the two early check-ins are #1 and #2', l === 'Line Shopper 1#1:WAITING, Line Shopper 2#2:WAITING', l, await shoot(op, 'line-started-desk-light'));
    check('1.4', 'result sentence is right', /The line is open\. Added 2 people\. 2 in line\./.test(body), (body.match(/The line is open\. [^\n]*/) || [''])[0]);
    await op.reload(); await settle(op);
    check('1.4', 'still there after reload', /Line Shopper 1/.test(await text(op)) && /Line Shopper 2/.test(await text(op)));
  });

  await step('1.5', 'repeat scan keeps the place', async () => {
    const { ctx, page, body } = await checkin('line1', 'cqaline000000000000000000');
    check('1.5', 'scan again: already checked in, still #1', /Already Checked In/.test(body) && /You.re #1 in line/.test(body), body.slice(0, 250), await shoot(page, 'checkin-again-phone-light', { full: false }));
    await ctx.close();
    await op.getByRole('button', { name: 'Start Line' }).first().click(); await op.waitForTimeout(300);
    await dialog(op).getByRole('button', { name: 'Start Line' }).click(); await settle(op, 900);
    check('1.5', 'running Start Line again changes nothing', (await line('cqaline000000000000000000')) === 'Line Shopper 1#1:WAITING, Line Shopper 2#2:WAITING' && /No one new to add/.test(await text(op)), await line('cqaline000000000000000000'));
  });

  await step('1.5b', 'the organizer and the team never take a place', async () => {
    for (const r of ['pro', 'team']) {
      const { ctx, page, body } = await checkin(r, 'cqaline000000000000000000');
      check('1.5b', `${r}: scanning with the line open gives no place`, !/in line/.test(body) && /You run this sale/.test(body), body.slice(0, 220));
      await open(ctx, '/sales/cqaline000000000000000000', { page });
      const b = await text(page);
      check('1.5b', `${r}: no Join Line card on the sale page`, (await card(page).count()) === 0 && !/virtual line|Join Line/i.test(b), (b.match(/[^\n]*(virtual line|Join Line)[^\n]*/i) || ['none'])[0], await shoot(page, `sale-own-${r}-phone-light`, { full: false }));
      const j = await call(page, 'POST', '/lines/cqaline000000000000000000/join');
      check('1.5b', `${r}: joining by request is refused in plain words`, j.status === 403 && /You run this sale/.test(j.data?.message || ''), JSON.stringify(j));
      const m = await call(page, 'GET', '/lines/cqaline000000000000000000/my-position');
      check('1.5b', `${r}: the server says canJoin false`, m.data?.canJoin === false, JSON.stringify(m));
      await ctx.close();
    }
    const l = await line('cqaline000000000000000000');
    check('1.5b', 'the line holds only shoppers', l === 'Line Shopper 1#1:WAITING, Line Shopper 2#2:WAITING', l);
  });

  await step('1.6', 'Join Line card', async () => {
    for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, 'line3');
      const page = await open(ctx, '/sales/cqaline000000000000000000');
      const c = card(page);
      await c.waitFor({ timeout: 10000 }).catch(() => {});
      const shot = await shoot(page, `join-line-${view}-${theme}`, { full: false });
      if (await c.count()) { await c.scrollIntoViewIfNeeded(); await c.screenshot({ path: `${L.OUT}/shots/join-card-${view}-${theme}.png` }); }
      check('1.6', `Join Line card can be joined ${view} ${theme}`, (await c.count()) === 1 && /This sale has a virtual line/.test(await c.innerText()), (await c.count()) ? await c.innerText() : 'no card ; page: ' + (await text(page)).slice(0, 500), shot);
      await ctx.close();
    }
    const ctx = await context('phone', 'light', 'line3');
    const page = await open(ctx, '/sales/cqaline000000000000000000');
    await card(page).getByRole('button', { name: 'Join Line' }).click();
    await page.waitForTimeout(1500);
    check('1.6', 'joining gives #3 with 2 ahead', /You.re #3 in line/.test(await card(page).innerText()) && /2 ahead of you/.test(await card(page).innerText()), await card(page).innerText());
    await page.reload(); await settle(page, 1200);
    check('1.6', 'place kept after reload', /You.re #3 in line/.test(await card(page).innerText()), await card(page).innerText(), await shoot(page, 'join-line-in-line-phone-light', { full: false }));
    await ctx.close();
    const dark = await context('desk', 'dark', 'line3');
    const dp = await open(dark, '/sales/cqaline000000000000000000');
    await card(dp).scrollIntoViewIfNeeded().catch(() => {});
    await shoot(dp, 'join-line-in-line-desk-dark', { full: false });
    await dark.close();
    const anon = await context('phone', 'light');
    const ap = await open(anon, '/sales/cqaline000000000000000000');
    const ab = await text(ap);
    check('1.6', 'signed-out visitor sees no Join Line card (recorded: is there any hint to sign in for the line?)', (await card(ap).count()) === 0, (ab.match(/[^\n]*\b(line|queue)\b[^\n]*/gi) || []).slice(0, 5).join(' / ') || 'no mention of a line at all', await shoot(ap, 'join-line-signed-out-phone-light', { full: false }));
    const q = await open(anon, '/sales/cqaline000000000000000000/checkin', { page: ap });
    check('1.6', 'signed-out scan goes to sign in and remembers the check-in', /login\?redirect=.*checkin/.test(q.url()), q.url());
    await q.locator('input[type="email"]').first().fill('qa-line4@example.com');
    await q.locator('input[type="password"]').first().fill('Qa-Release-Check-1');
    await q.locator('form button[type="submit"]').first().click();
    await q.waitForURL(/checkin/, { timeout: 20000 }).catch(() => {});
    await q.waitForFunction(() => /Checked In|Failed/.test(document.body.innerText), null, { timeout: 20000 }).catch(() => {});
    check('1.6', 'after signing in the scan completes and gives #4', /Checked In!/.test(await text(q)) && /#4 in line/.test(await text(q)), `${q.url()} ${(await text(q)).slice(0, 200)}`, await shoot(q, 'checkin-after-login-phone-light', { full: false }));
    await anon.close();
  });

  await step('1.7', 'organizer page with people, every width and theme', async () => {
    for (const [view, theme] of CONFIGS) {
      const ctx = await context(view, theme, 'pro');
      const page = await open(ctx, '/organizer/line-queue/cqaline000000000000000000');
      await shoot(page, `line-four-waiting-${view}-${theme}`);
      if (view === 'phone') { await page.getByRole('button', { name: 'Start Line' }).first().click(); await page.waitForTimeout(400); await shoot(page, `line-start-dialog-${view}-${theme}`, { full: false }); }
      await ctx.close();
    }
  });

  const row = (name) => op.locator('.card').filter({ hasText: name });
  await step('1.8', 'Call Next', async () => {
    op = await open(org, '/organizer/line-queue/cqaline000000000000000000', { page: op });
    await op.getByRole('button', { name: /Call Next #1/ }).click();
    await settle(op, 800);
    const l = await line('cqaline000000000000000000');
    check('1.8', 'first person is called', /Shopper 1#1:NOTIFIED/.test(l), `${l} | ${(await text(op)).match(/Next person[^\n]*/)?.[0] || 'no toast seen'}`, await shoot(op, 'line-called-desk-light'));
    const ctx = await context('phone', 'dark', 'line1');
    const page = await open(ctx, '/sales/cqaline000000000000000000');
    check('1.8', 'the shopper sees that it is their turn', /You.re up\. Head to the entrance now/.test(await card(page).innerText()), await card(page).innerText(), await shoot(page, 'join-line-called-phone-dark', { full: false }));
    await ctx.close();
  });
  await step('1.9', 'Skip', async () => {
    await op.getByRole('button', { name: /Skip Line Shopper 1/ }).click(); await settle(op, 800);
    let l = await line('cqaline000000000000000000');
    check('1.9', 'skipped person goes to the end and waits again', l === 'Line Shopper 2#2:WAITING, Line Shopper 3#3:WAITING, Line Shopper 4#4:WAITING, Line Shopper 1#5:WAITING', l, await shoot(op, 'line-skipped-desk-light'));
    await op.getByRole('button', { name: /Skip Line Shopper 1/ }).click(); await settle(op, 500);
    check('1.9', 'skipping the last person says there is nowhere to move them', /nowhere to move them/.test(await text(op)) && (await line('cqaline000000000000000000')) === l, (await text(op)).match(/[^\n]*nowhere[^\n]*/)?.[0] || 'message not seen', await shoot(op, 'line-skip-last-desk-light', { full: false }));
  });
  await step('1.10', 'Remove', async () => {
    await op.getByRole('button', { name: /Remove Line Shopper 3/ }).click(); await op.waitForTimeout(300);
    const d = await dialog(op).innerText().catch(() => '');
    check('1.10', 'Remove asks first', /Remove from line\?/.test(d) && /Line Shopper 3 will lose their place/.test(d), d, await shoot(op, 'line-remove-dialog-desk-light', { full: false }));
    await dialog(op).getByRole('button', { name: 'Remove' }).click(); await settle(op, 900);
    check('1.10', 'removed person is gone and nobody else moved', !/Line Shopper 3/.test((await row('Line Shopper 3').allInnerTexts()).join('')) && /Shopper 2#2:WAITING.*Shopper 3#3:CANCELLED.*Shopper 4#4:WAITING/.test(await line('cqaline000000000000000000')), await line('cqaline000000000000000000'), await shoot(op, 'line-removed-desk-light'));
    const ctx = await context('phone', 'light', 'line3');
    const page = await open(ctx, '/sales/cqaline000000000000000000');
    check('1.10', 'the removed shopper can join again', /Join Line/.test(await card(page).innerText()), await card(page).innerText());
    await card(page).getByRole('button', { name: 'Join Line' }).click(); await page.waitForTimeout(1200);
    check('1.10', 'rejoining goes to the end (#6)', /#6 in line/.test(await card(page).innerText()), await card(page).innerText());
    await card(page).getByRole('button', { name: 'Leave Line' }).click(); await page.waitForTimeout(1200);
    check('1.10', 'Leave Line offers Join Line again', /Join Line/.test(await card(page).innerText().catch(() => '')), await card(page).innerText().catch(() => 'no card'));
    await ctx.close();
  });
  await step('1.11', 'Entered', async () => {
    await op.getByRole('button', { name: /Mark Line Shopper 2 as entered/ }).click(); await settle(op, 900);
    check('1.11', 'marked as entered', /Shopper 2#2:ENTERED/.test(await line('cqaline000000000000000000')), await line('cqaline000000000000000000'));
    const { ctx, page, body } = await checkin('line2', 'cqaline000000000000000000');
    check('1.11', 'someone who went in is not put back in line by a scan', /Shopper 2#2:ENTERED/.test(await line('cqaline000000000000000000')) && !/in line/.test(body), body.slice(0, 200));
    await open(ctx, '/sales/cqaline000000000000000000', { page });
    check('1.11', 'their sale page says they have gone in', /You have gone in/.test(await card(page).innerText().catch(() => '')), await card(page).innerText().catch(() => 'no card'), await shoot(page, 'join-line-entered-phone-light', { full: false }));
    await ctx.close();
  });
  await step('1.12', 'Close Line and reopen', async () => {
    await op.getByRole('button', { name: 'Close Line' }).first().click(); await op.waitForTimeout(300);
    const d = await dialog(op).innerText().catch(() => '');
    check('1.12', 'Close Line asks first', /Close the line\?/.test(d) && /keeps their place/.test(d), d, await shoot(op, 'line-close-dialog-desk-light', { full: false }));
    await dialog(op).getByRole('button', { name: 'Close Line' }).click(); await settle(op, 900);
    check('1.12', 'page says the line is closed to new people', /The line is closed to new people\. Finish the people already in it/.test(await text(op)), '', await shoot(op, 'line-closed-desk-light'));
    { const ctx = await context('phone', 'light', 'pro'); const p = await open(ctx, '/organizer/line-queue/cqaline000000000000000000'); await shoot(p, 'line-closed-phone-light'); await ctx.close(); }
    for (const theme of ['light', 'dark']) {
      const ctx = await context('phone', theme, 'line5');
      const page = await open(ctx, '/sales/cqaline000000000000000000');
      const b = await text(page);
      check('1.12', `sale page says closed (${theme})`, /The line for this sale is closed to new people/.test(b) && !(await page.getByRole('button', { name: 'Join Line' }).count()), '', await shoot(page, `join-line-closed-phone-${theme}`, { full: false }));
      if (theme === 'light') { const r = await call(page, 'POST', '/lines/cqaline000000000000000000/join'); check('1.12', 'join request refused while closed', r.status === 400, JSON.stringify(r)); }
      await ctx.close();
    }
    let r = await checkin('line5', 'cqaline000000000000000000');
    check('1.12', 'check-in while closed works but gives no place', /Checked In!/.test(r.body) && !/in line/.test(r.body), r.body.slice(0, 200)); await r.ctx.close();
    r = await checkin('line4', 'cqaline000000000000000000');
    check('1.12', 'someone already in line keeps the place while closed', /#4 in line/.test(r.body), r.body.slice(0, 200)); await r.ctx.close();
    await op.getByRole('button', { name: /Call Next #4/ }).click(); await settle(op, 700);
    check('1.12', 'people in line can still be called while closed', /Shopper 4#4:NOTIFIED/.test(await line('cqaline000000000000000000')), await line('cqaline000000000000000000'));
    await op.getByRole('button', { name: 'Start Line' }).first().click(); await op.waitForTimeout(300);
    await dialog(op).getByRole('button', { name: 'Start Line' }).click(); await settle(op, 900);
    const l = await line('cqaline000000000000000000');
    check('1.12', 'Start Line reopens it, keeps places and adds the check-in from while it was closed', /Shopper 4#4:NOTIFIED/.test(l) && /Shopper 1#5:WAITING/.test(l) && /Shopper 5#7:WAITING/.test(l), l, await shoot(op, 'line-reopened-desk-light'));
  });

  await step('1.13', 'a day that has ended', async () => {
    const page = await open(org, '/organizer/line-queue/cqalineover00000000000000');
    await page.getByRole('button', { name: 'Start Line' }).first().click(); await page.waitForTimeout(300);
    await dialog(page).getByRole('button', { name: 'Start Line' }).click(); await settle(page, 900);
    check('1.13', 'a finished sale cannot open a line', /This sale has ended/.test(await text(page)), (await text(page)).match(/[^\n]*ended[^\n]*/)?.[0], await shoot(page, 'line-over-desk-light'));
    // The line was open all day, the sale closed an hour ago: people are still in it.
    await db.smsSendLog.create({ data: { organizerId: 'qa-org-pro', saleId: 'cqalineover00000000000000', message: '[line] open', segments: 0, recipientCount: 0, sentCount: 0, status: 'COMPLETE', createdAt: new Date(Date.now() - 5 * H) } });
    await db.lineEntry.create({ data: { saleId: 'cqalineover00000000000000', userId: 'qa-line6', position: 1, status: 'WAITING' } });
    await open(org, '/organizer/line-queue/cqalineover00000000000000', { page });
    check('1.13', 'just after closing the organizer can finish the people left, nobody new', /closed to new people/.test(await text(page)) && /Line Shopper 6/.test(await text(page)), (await text(page)).slice(0, 700), await shoot(page, 'line-over-finish-desk-light'));
    const ctx = await context('phone', 'light', 'line6');
    const sp = await open(ctx, '/sales/cqalineover00000000000000');
    check('1.13', 'the ended sale page shows no line', (await card(sp).count()) === 0, '', await shoot(sp, 'sale-over-phone-light', { full: false }));
    await ctx.close();
    // Two-day sale: day one's line still has someone, day two opens in under 24 hours.
    await db.smsSendLog.create({ data: { organizerId: 'qa-org-pro', saleId: 'cqalinedays00000000000000', message: '[line] open', segments: 0, recipientCount: 0, sentCount: 0, status: 'COMPLETE', createdAt: new Date(Date.now() - 8 * H) } });
    await db.lineEntry.create({ data: { saleId: 'cqalinedays00000000000000', userId: 'qa-line6', position: 1, status: 'WAITING' } });
    await open(org, '/organizer/line-queue/cqalinedays00000000000000', { page });
    const before = await text(page);
    check('1.13', 'three hours after day one closed its line is over', /not open/.test(before), before.slice(0, 500), await shoot(page, 'line-day-ended-desk-light'));
    await page.getByRole('button', { name: 'Start Line' }).first().click(); await page.waitForTimeout(300);
    await dialog(page).getByRole('button', { name: 'Start Line' }).click(); await settle(page, 900);
    const after = await text(page);
    check('1.13', "day two's line opens without yesterday's shopper", /The line is open\. No one new to add\. 0 in line/.test(after) && !/Line Shopper 6/.test(after), (after.match(/The line[^\n]*/) || [''])[0], await shoot(page, 'line-day-two-desk-light'));
    await page.close();
  });

  await step('1.14', 'print kit QR and plan gate', async () => {
    const u = await context('desk', 'light', 'simpleup');
    let page = await open(u, '/organizer/print-kit/cqalineup0000000000000000');
    let b = await text(page);
    check('1.14', 'SIMPLE with the $9.99 upgrade: check-in QR in the print kit', /Check.?In/i.test(b) && (await page.getByRole('button', { name: /Check.?In/i }).count()) > 0, (await page.getByRole('button').allInnerTexts()).filter((x) => /check|line|queue/i.test(x)).join(' / '), await shoot(page, 'printkit-upgraded-desk-light'));
    const imgs = await page.locator('img[src*="qrserver"]').evaluateAll((i) => i.map((x) => decodeURIComponent(x.src)));
    check('1.14', 'the QR points at the check-in page of this sale', imgs.some((s) => s.includes('/sales/cqalineup0000000000000000/checkin')), imgs.join('\n'));
    await open(u, '/organizer/print-kit/cqalinenoup00000000000000', { page });
    b = await text(page);
    check('1.14', 'same organizer, sale without the upgrade: no check-in QR', (await page.getByRole('button', { name: /Check.?In/i }).count()) === 0 && !(await page.locator('img[src*="checkin"]').count()), '', await shoot(page, 'printkit-not-upgraded-desk-light'));
    await open(u, '/organizer/line-queue/cqalineup0000000000000000', { page });
    check('1.14', 'upgraded sale: line page opens', (await page.getByRole('button', { name: 'Start Line' }).count()) > 0, '', await shoot(page, 'line-upgraded-desk-light'));
    await page.getByRole('button', { name: 'Start Line' }).first().click(); await page.waitForTimeout(300);
    await dialog(page).getByRole('button', { name: 'Start Line' }).click(); await settle(page, 900);
    check('1.14', 'upgraded sale: Start Line works', /The line is open/.test(await text(page)), (await text(page)).match(/The line[^\n]*/)?.[0]);
    await open(u, '/organizer/line-queue/cqalinenoup00000000000000', { page });
    check('1.14', 'not upgraded sale: upgrade card', /\$9\.99/.test(await text(page)) && !(await page.getByRole('button', { name: 'Start Line' }).isVisible().catch(() => false)), (await text(page)).slice(0, 600), await shoot(page, 'line-gate-not-upgraded-desk-light'));
    const r = await call(page, 'POST', '/lines/cqalinenoup00000000000000/start', {});
    check('1.14', 'not upgraded sale: start request refused', r.status === 403, JSON.stringify(r).slice(0, 200));
    await u.close();
    for (const theme of ['light', 'dark']) {
      const s = await context('phone', theme, 'simple');
      page = await open(s, '/organizer/print-kit/cqasimple0000000000000000');
      check('1.14', `SIMPLE organizer print kit has no check-in QR (${theme})`, (await page.getByRole('button', { name: /Check.?In/i }).count()) === 0, '', await shoot(page, `printkit-simple-phone-${theme}`));
      await open(s, '/organizer/line-queue/cqasimple0000000000000000', { page });
      check('1.14', `SIMPLE organizer sees the upgrade card on the line page (${theme})`, /PRO/.test(await text(page)), '', await shoot(page, `line-gate-simple-phone-${theme}`));
      if (theme === 'light') { const x = await call(page, 'POST', '/lines/cqaline000000000000000000/start', {}); check('1.14', "another organizer cannot start someone else's line", x.status === 403, JSON.stringify(x).slice(0, 200)); }
      await s.close();
    }
    for (const [view, theme] of [['phone', 'dark'], ['desk', 'dark']]) {
      const p = await context(view, theme, 'pro');
      page = await open(p, '/organizer/print-kit/cqaline000000000000000000');
      check('1.14', `PRO print kit has the check-in QR (${view} ${theme})`, (await page.getByRole('button', { name: /Check.?In/i }).count()) > 0, '', await shoot(page, `printkit-pro-${view}-${theme}`));
      await p.close();
    }
  });
  await org.close();
});
