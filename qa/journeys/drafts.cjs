// F. The half-made sale in this browser: reloads at once, a closed tab, two tabs, two people, a finished sale, a full store.
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
const { CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, states, expected } = L;
expected.push(/^500 GET \/api\/geocode\?/); // an outside address look-up, cut off here
const EMPTY = async (page) => (await W.nameBox(page).inputValue()) === '' && !(await page.locator('[id^="sale-type-"][aria-checked="true"]').count());
const create = async (ctx, page) => { const p = page || (await ctx.newPage()); if (!page) await W.listen(p); await open(ctx, '/organizer/create-sale', { page: p }); await W.nameBox(p).waitFor({ timeout: 20000 }).catch(() => p.waitForTimeout(500)); return p; };
const reload = async (page) => { await page.reload(); await settle(page, 1000); };
const kind = (page) => page.locator('[id^="sale-type-"][aria-checked="true"]').first().getAttribute('id').catch(() => null);
const kept = (page) => page.evaluate(() => { const of = (s) => { const f = JSON.parse(s.getItem('findasale_create_sale_draft') || 'null'); return f && `${f.title || '(no name)'} / ${JSON.parse(s.getItem('findasale_create_sale_draft_photos') || 'null')?.urls?.length ?? 0} photos`; }; return { tab: of(sessionStorage), browser: of(localStorage) }; });
/** A yard sale up to and with step 2; the page is then on the photos. */
const toPhotos = async (page, title, n = 20) => { await W.stepOne(page, { type: 'YARD', title }); await W.next(page); await W.place(page); await W.dates(page, { start: W.day(n), end: W.day(n), opens: '09:00', closes: '14:00' }); await W.next(page); };
/** From the first step on to the photos of a draft that came back. */
const photosBack = async (page) => { await W.next(page); await W.next(page); await page.waitForTimeout(500); return W.shownPhotos(page); };
const finishIt = async (page) => { await W.next(page); await W.next(page); await W.publish(page); await W.live(page); };

main(async () => {
  for (const n of [1, 2, 3, 4, 5]) await step('F0', `sign in ${n}`, async () => { const { ctx } = await signIn(`draft${n}`); check('F0', `organizer ${n} signs in`, true); await ctx.close(); });

  for (const [i, [view, theme]] of CONFIGS.entries()) {
    const role = `draft${i + 1}`, tag = `${view}-${theme}`, title = `Hazel Draft Sale ${i + 1}`;
    const ctx = await context(view, theme, role); const page = await create(ctx);
    await step('F1', `typed, then reloaded at once ${tag}`, async () => {
      check('F1', `nothing is kept of a form nobody touched ${tag}`, (await reload(page), W.same(await kept(page), { tab: null, browser: null })), JSON.stringify(await kept(page)));
      await W.stepOne(page, { type: 'ESTATE', title, description: 'Typed just now.' }); await page.reload(); await settle(page, 1000);
      check('F1', `name, kind and description typed on step 1 are back after a reload at once ${tag}`, (await W.nameBox(page).inputValue()) === title && (await kind(page)) === 'sale-type-ESTATE' && (await page.getByPlaceholder(/Tell shoppers what to expect/).inputValue().catch(() => 'closed')) === 'Typed just now.', `"${await W.nameBox(page).inputValue()}" ${await kind(page)} "${await page.getByPlaceholder(/Tell shoppers what to expect/).inputValue().catch(() => 'closed')}"`);
      await shoot(page, `F1-typed-text-back-${tag}`, { full: false, at: 'input[aria-describedby*="sale-name-helper"]' });
      await W.next(page); await W.place(page); await W.dates(page, { start: W.day(20), end: W.day(21), opens: '10:00', closes: '16:00' }); await page.reload(); await settle(page, 1000); await W.next(page);
      const f = [await page.locator('#address').inputValue(), await page.getByLabel('City', { exact: true }).inputValue(), await page.getByLabel('State', { exact: true }).inputValue(), await page.getByLabel('ZIP', { exact: true }).inputValue(), await page.getByLabel('Start date').inputValue(), await page.getByLabel('End date').inputValue(), await page.getByLabel('Open', { exact: true }).inputValue(), await page.getByLabel('Close', { exact: true }).inputValue()];
      check('F1', `address, dates and hours typed on step 2 are back after a reload at once ${tag}`, W.same(f, ['412 Quince Hollow Rd', 'Paw Paw', 'MI', '49079', W.day(20), W.day(21), '10:00', '16:00']), f.join(' , '));
      await W.next(page); await W.next(page); await page.getByPlaceholder(/Park along Caldwell/).fill('Ring twice.'); await page.reload(); await settle(page, 1000); await W.next(page); await W.next(page); await W.next(page);
      check('F1', `the note typed on step 4 is back after a reload at once ${tag}`, (await page.getByPlaceholder(/Park along Caldwell/).inputValue()) === 'Ring twice.');
      await page.locator('div.sticky').getByRole('button', { name: 'Back' }).first().click(); await page.waitForTimeout(500);
    });
    await step('F2', `photos taken off, moved and added, then reloaded at once ${tag}`, async () => {
      const had = await W.addPhotos(page, [W.photo(1), W.photo(2), W.photo(3)], 0); await page.reload(); await settle(page, 1000);
      let now = await photosBack(page); check('F2', `three photos in one go, reloaded at once ${tag}`, had.length === 3 && W.same(now, had), `had ${had} ; now ${now}`);
      await page.getByRole('button', { name: 'Remove photo 2' }).click(); await page.reload(); await settle(page, 1000);
      now = await photosBack(page); check('F2', `one taken off, reloaded at once: it stays away and the others stay ${tag}`, W.same(now, [had[0], had[2]]), `had ${had} ; now ${now}`); await shoot(page, `F2-one-photo-taken-off-${tag}`, { full: false });
      await page.getByRole('button', { name: 'Move photo 2 left' }).click(); await page.reload(); await settle(page, 1000);
      now = await photosBack(page); check('F2', `another cover, reloaded at once: the order stays ${tag}`, W.same(now, [had[2], had[0]]), `had ${had} ; now ${now}`);
      for (let k = now.length; k; k--) await page.getByRole('button', { name: 'Remove photo 1' }).click(); await page.reload(); await settle(page, 1000);
      now = await photosBack(page); check('F2', `all taken off, reloaded at once: none comes back ${tag}`, now.length === 0, `now ${now.join(',') || 'none'}`);
      const own = await W.addPhotos(page, [W.photo(4), W.photo(5)], 0);
      // The tab is closed; the draft of the browser opens in another one.
      await page.close({ runBeforeUnload: true }); await new Promise((r) => setTimeout(r, 800));
      const p = await create(ctx); check('F2', `the tab closed at once after an upload, a new tab has the draft ${tag}`, (await W.nameBox(p).inputValue()) === title && W.same(await photosBack(p), own), `${JSON.stringify(await kept(p))} ; ${await W.shownPhotos(p)}`);
      // Published, and the "is live" screen reloaded at once.
      await finishIt(p); await L.pix(p, `F3-live-${tag}`); await p.reload(); await settle(p, 1200);
      const rows = await W.mine(role), s = await W.stored(rows[0].id);
      check('F3', `published: one sale with its two photos and its note ${tag}`, rows.length === 1 && s.status === 'PUBLISHED' && W.same(s.photos, own) && rows[0].notes === 'Ring twice.', JSON.stringify({ count: rows.length, ...s }));
      check('F3', `the "is live" screen reloaded: an empty form, the finished sale isn't the next draft ${tag}`, (await EMPTY(p)) && W.same(await kept(p), { tab: null, browser: null }), `"${await W.nameBox(p).inputValue()}" ${JSON.stringify(await kept(p))}`); await shoot(p, `F3-empty-after-live-${tag}`, { full: false });
      // The sale after it, with photos, leaves the first alone.
      await toPhotos(p, `${title} second`, 26); const next = await W.addPhotos(p, [W.photo(1)], 0); await p.reload(); await settle(p, 1000); await photosBack(p); await finishIt(p);
      const two = await W.mine(role); check('F3', `the next sale is one of its own, the first is as it was ${tag}`, two.length === 2 && W.same(await W.stored(rows[0].id), s) && W.same((await W.stored(two[1].id)).photos, next), JSON.stringify(two.map((r) => [r.title, r.photoUrls.length, r.status]))); await p.close();
    });
    await ctx.close();
  }

  // Two tabs, each with a sale of its own.
  for (const [view, theme] of [['desk', 'light'], ['phone', 'dark']]) await step('F4', `two tabs, two sales ${view}`, async () => {
    const role = 'draft5', ctx = await context(view, theme, role); const before = (await W.mine(role)).length;
    const a = await create(ctx), b = await create(ctx); const [ta, tb] = [`Amber Tab Sale ${view}`, `Basil Tab Sale ${view}`];
    await toPhotos(a, ta, 22); const pa = await W.addPhotos(a, [W.photo(1), W.photo(2)], 0);
    await toPhotos(b, tb, 23); const pb = await W.addPhotos(b, [W.photo(3)], 0);
    await a.reload(); await settle(a, 1000); await b.reload(); await settle(b, 1000);
    const na = await W.nameBox(a).inputValue(), nb = await W.nameBox(b).inputValue(), qa = await photosBack(a), qb = await photosBack(b);
    check('F4', `after a reload each tab has its own sale and photos ${view}`, na === ta && nb === tb && W.same(qa, pa) && W.same(qb, pb), `${na}: ${qa} ; ${nb}: ${qb}`);
    await finishIt(a); await b.reload(); await settle(b, 1000);
    check('F4', `one published: the other tab still has its own ${view}`, (await W.nameBox(b).inputValue()) === tb && W.same(await photosBack(b), pb), JSON.stringify(await kept(b)));
    await finishIt(b); const rows = (await W.mine(role)).slice(before);
    check('F4', `two sales, each with its own photos ${view}`, rows.length === 2 && W.same((await W.stored(rows.find((r) => r.title === ta).id)).photos, pa) && W.same((await W.stored(rows.find((r) => r.title === tb).id)).photos, pb), JSON.stringify(rows.map((r) => [r.title, r.status, r.photoUrls.length])));
    await a.close(); await b.close(); await ctx.close();
  });
  // The same half-made sale open in two tabs.
  await step('F5', 'one sale in two tabs', async () => {
    const role = 'draft5', ctx = await context('desk', 'light', role), before = (await W.mine(role)).length, t = 'Clover Twice Sale';
    const a = await create(ctx); await toPhotos(a, t, 24); const own = await W.addPhotos(a, [W.photo(1), W.photo(2)], 0);
    const b = await create(ctx); check('F5', 'a second tab opens the same draft', (await W.nameBox(b).inputValue()) === t && W.same(await photosBack(b), own), await W.nameBox(b).inputValue());
    await finishIt(a); await b.reload(); await settle(b, 1000); const c = await create(ctx);
    console.log('SECOND TAB AFTER PUBLISHING IN THE FIRST', await W.nameBox(b).inputValue(), JSON.stringify(await kept(b)));
    check('F5', 'published in one tab, the other reloaded: a new tab starts empty', await EMPTY(c), `"${await W.nameBox(c).inputValue()}" ${JSON.stringify(await kept(c))}`);
    if ((await W.nameBox(b).inputValue()) === t) { await photosBack(b); await finishIt(b); }
    const rows = (await W.mine(role)).slice(before); check('F5', 'and there is exactly one sale', rows.length === 1 && W.same((await W.stored(rows[0].id)).photos, own), JSON.stringify(rows.map((r) => [r.title, r.status, r.photoUrls.length])));
    await ctx.close();
  });
  // Two people, one browser.
  await step('F6', 'another person in the same browser', async () => {
    const t = 'Dill Private Sale', ctx = await context('desk', 'light', 'draft1'), a = await create(ctx); await toPhotos(a, t, 24); await W.addPhotos(a, [W.photo(1)], 0);
    await a.locator('div.sticky').getByRole('button', { name: 'Back' }).first().click(); await a.waitForTimeout(400); await a.locator('#address').fill('9 Secret Ln');
    await ctx.clearCookies(); await ctx.addCookies(states.draft2.cookies); // the second person signs in, the first one's page is still open
    const b = await create(ctx); check('F6', "a new tab of the second person doesn't show the first one's sale", await EMPTY(b), `"${await W.nameBox(b).inputValue()}" ${JSON.stringify(await kept(b))}`);
    await a.reload(); await settle(a, 1200); check('F6', "the first one's own tab, reloaded, is empty for the second person", await EMPTY(a), `"${await W.nameBox(a).inputValue().catch(() => a.url())}" ${JSON.stringify(await kept(a))}`); await L.pix(a, 'F6-second-person');
    check('F6', 'nothing of it is left in the page or the browser', !/Secret Ln|Dill Private/.test((await text(a)) + JSON.stringify(await a.evaluate(() => [{ ...localStorage }, { ...sessionStorage }]))), JSON.stringify(await kept(a)));
    await W.stepOne(a, { type: 'YARD', title: 'Second Person Sale' }); await reload(a); check('F6', 'the second person has a draft of their own', (await W.nameBox(a).inputValue()) === 'Second Person Sale');
    await ctx.close();
  });
  await step('F7', 'photos while those of the server are loading, and a full store', async () => {
    const role = 'draft3', t = 'Elder Slow Sale', ctx = await context('desk', 'light', role), a = await create(ctx); await toPhotos(a, t, 24); const own = await W.addPhotos(a, [W.photo(1), W.photo(2)], 0); await W.next(a); await W.next(a);
    let faked = 0; expected.push(/^500 PATCH \/api\/sales\/[^/]+\/status$/);
    await a.route('**/api/sales/*/status', (r) => (faked++ ? r.fallback() : r.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"Server error while updating sale status"}' })));
    await W.publish(a); await a.waitForTimeout(2500); const id = (await W.mine(role, t))[0].id;
    let hold = true; await a.route((u) => u.pathname === `/api/sales/${id}`, async (r) => { while (hold) await new Promise((x) => setTimeout(x, 200)); return r.fallback(); });
    await a.reload(); await a.waitForTimeout(2500); await a.reload(); await a.waitForTimeout(2500); // left again before the answer came
    check('F7', 'reloaded twice before the photos of the server came: they are still kept', W.same(await photosBack(a), own), `${await W.shownPhotos(a)} ; ${JSON.stringify(await kept(a))}`); await L.pix(a, 'F7-server-photos-loading');
    hold = false; await a.waitForTimeout(1500); await a.reload(); await settle(a, 1200); const back = await photosBack(a); check('F7', 'and once they came', W.same(back, own), String(back));
    // Storage that takes nothing more: the page goes on and what was saved before is still readable.
    await a.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }; });
    const more = await W.addPhotos(a, [W.photo(3)], 300); await finishIt(a); const s = await W.stored(id), n = (await W.mine(role, t)).length;
    check('F7', 'with a full store the sale still publishes with all photos, once', n === 1 && s.status === 'PUBLISHED' && W.same(s.photos, more) && more.length === 3, JSON.stringify({ n, ...s }));
    await a.reload(); await settle(a, 1200); check('F7', 'after a publish with a full store: what create-sale opens with (for information)', null, `"${await W.nameBox(a).inputValue()}" ${JSON.stringify(await kept(a))}`); await ctx.close();
  });
  await step('F8', 'for information', async () => {
    const ctx = await context('desk', 'light', 'draft4'), a = await create(ctx); await W.stepOne(a, { type: 'YARD', title: 'Fern Link Sale' });
    await a.evaluate(() => window.next.router.push('/organizer/dashboard')); await settle(a, 1200); await a.evaluate(() => window.next.router.push('/organizer/create-sale')); await settle(a, 1200);
    check('F8', 'typed text, then a link inside the site, then back (for information)', null, `"${await W.nameBox(a).inputValue()}"`);
    await a.evaluate(() => { localStorage.clear(); sessionStorage.clear(); }); await a.goto('about:blank');
    const idle = await create(ctx), b = await create(ctx); await toPhotos(b, 'Ginger Phone Sale', 24); await W.addPhotos(b, [W.photo(1)], 0); await b.close({ runBeforeUnload: true });
    await idle.bringToFront(); await idle.waitForTimeout(33000); const c = await create(ctx);
    check('F8', 'an empty create-sale left open 33 seconds beside a draft of a closed tab (for information)', null, `new tab opens with "${await W.nameBox(c).inputValue()}" ${JSON.stringify(await kept(c))}`); await ctx.close();
  });
});
