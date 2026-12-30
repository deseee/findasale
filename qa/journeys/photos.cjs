// B. Sale photos and half-made sales survive reloads, a failed publish and the next sale.
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
const { db, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, expected } = L;
// Looks an address up on the internet, which the test copy cannot reach.
expected.push(/^500 GET \/api\/geocode\?/);
expected.push(/^500 PATCH \/api\/sales\/[^/]+\/status$/); // the publish that is made to fail
main(async () => {
  let n = 0;
  for (const [view, theme] of CONFIGS) {
    n += 1;
    const role = `org${n}`, tag = `${view}-${theme}`, first = `Fernwood Photo Sale ${n}`, second = `Marigold Second Sale ${n}`;
    const [d1, d2] = [W.day(20), W.day(21)];
    await step('B0', `sign in ${tag}`, async () => { const { ctx } = await signIn(role, view, theme); check('B0', `organizer signs in ${tag}`, true); await ctx.close(); });
    const ctx = await context(view, theme, role), anon = await context(view, theme);
    let photos = [], firstId = '', firstStored = null;
    const page = await ctx.newPage(); await W.listen(page);
    /** Step 1 to 3 with what the draft brought back. */
    const fields = async () => {
      const f = { title: await W.nameBox(page).inputValue(), type: await page.locator('[id^="sale-type-"][aria-checked="true"]').first().getAttribute('id').catch(() => null) };
      await W.next(page);
      Object.assign(f, { start: await page.getByLabel('Start date').inputValue(), end: await page.getByLabel('End date').inputValue(), address: await page.locator('#address').inputValue(), city: await page.getByLabel('City', { exact: true }).inputValue(), state: await page.getByLabel('State', { exact: true }).inputValue() });
      await W.next(page); await page.waitForTimeout(500);
      f.photos = await W.shownPhotos(page);
      return f;
    };
    const right = (f) => f.title === first && f.type === 'sale-type-ESTATE' && f.start === d1 && f.end === d2 && f.address === '412 Quince Hollow Rd' && f.city === 'Paw Paw' && f.state === 'MI';

    await step('B1', `photos and a reload half-way ${tag}`, async () => {
      await open(ctx, '/organizer/create-sale', { page });
      await W.stepOne(page, { type: 'ESTATE', title: first, description: 'Oak furniture and a full workshop.' }); await W.next(page);
      await W.place(page); await W.dates(page, { start: d1, end: d2, opens: '09:00', closes: '16:00' }); await W.next(page);
      const one = await W.addPhotos(page, [W.photo(1)]);
      photos = await W.addPhotos(page, [W.photo(2), W.photo(3)]);
      check('B1', `a cover and two more photos upload ${tag}`, one.length === 1 && photos.length === 3 && photos[0] === one[0] && photos.every((p) => /^up\d+/.test(p)), `${photos.join(', ')} ; ${(await W.said(page)).match(/[^|]*(failed|upload)[^|]*/i)?.[0] || 'no message'}`);
      await shoot(page, `B1-photos-${tag}`, { full: false, at: 'main img[alt="Photo 1"]' });
      // Straight after the upload, without Continue.
      await page.reload(); await settle(page, 1200);
      let f = await fields();
      check('B1', `reload right after the upload, before Continue: fields are back ${tag}`, right(f), JSON.stringify(f));
      check('B1b', `reload right after the upload, before Continue: photos are back ${tag}`, W.same(f.photos, photos), `had ${photos.join(', ')} ; now ${f.photos.join(', ') || 'none'}`);
      await shoot(page, `B1b-photos-after-quick-reload-${tag}`, { full: false });
      if (n === 1 && !W.same(f.photos, photos)) { // the same after waiting for the save that runs every 30 seconds
        const again = await W.addPhotos(page, [W.photo(1), W.photo(2)]); await page.waitForTimeout(33000);
        await page.reload(); await settle(page, 1200); f = await fields();
        check('B1', 'left alone for 33 seconds after the upload, then reloaded: photos are back', W.same(f.photos, again), `had ${again.join(', ')} ; now ${f.photos.join(', ') || 'none'}`);
        for (let k = f.photos.length; k; k--) { await page.getByRole('button', { name: /^Remove/ }).first().click(); await page.waitForTimeout(200); }
        console.log('left after removing', (await W.shownPhotos(page)).length); f.photos = [];
      }
      if (!W.same(f.photos, photos)) { await W.addPhotos(page, [W.photo(1)]); photos = await W.addPhotos(page, [W.photo(2), W.photo(3)]); }
      await W.next(page);
      await page.getByPlaceholder(/Park along Caldwell/).fill('Park behind the barn.'); await W.next(page);
      await page.reload(); await settle(page, 1200);
      f = await fields();
      check('B1', `reload on the last step: all fields and the three photos are back, in order ${tag}`, right(f) && W.same(f.photos, photos), JSON.stringify(f));
      await shoot(page, `B1-photos-after-reload-${tag}`, { full: false, at: 'main img[alt="Photo 1"]' });
      await W.next(page);
      check('B1', `the note is back too ${tag}`, (await page.getByPlaceholder(/Park along Caldwell/).inputValue()) === 'Park behind the barn.');
      await W.next(page);
      check('B1', `the review counts three photos ${tag}`, /3 photos · cover set/.test(await text(page)));
    });

    await step('B2', `a publish that fails once ${tag}`, async () => {
      let failed = 0;
      await page.route('**/api/sales/*/status', (r) => (failed++ ? r.fallback() : r.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"Server error while updating sale status"}' })));
      await W.publish(page); await page.waitForTimeout(2500);
      let rows = await W.mine(role, first);
      check('B2', `the failed publish says so and stays on the page ${tag}`, failed === 1 && /Ready to publish/.test(await W.heading(page)) && /Server error|Failed/.test(await W.said(page)), `${failed} faked ; ${(await W.said(page)).match(/[^|]*(Server error|Failed)[^|]*/)?.[0]}`);
      check('B2', `one draft with the three photos in the database ${tag}`, rows.length === 1 && rows[0].status === 'DRAFT' && W.same((await W.stored(rows[0].id)).photos, photos), JSON.stringify(rows.length && (await W.stored(rows[0].id))));
      await shoot(page, `B2-publish-failed-${tag}`, { full: false });
      if (n === 2) { // the short sign-in ran out meanwhile; the long one is still good
        const cookies = await ctx.cookies(); await ctx.clearCookies(); await ctx.addCookies(cookies.filter((c) => c.name !== 'accessToken'));
        console.log('cookies kept', cookies.map((c) => c.name).join(', '), '-> without accessToken');
      }
      await page.reload(); await settle(page, 1500);
      const f = await fields();
      check('B2', `after a reload the draft still has its fields and photos ${tag}${n === 2 ? ' (sign-in had expired)' : ''}`, right(f) && W.same(f.photos, photos), JSON.stringify(f));
      await W.next(page); await W.next(page); await shoot(page, `B2-review-second-try-${tag}`, { full: false });
      await W.publish(page); await W.live(page);
      rows = await W.mine(role, first);
      firstId = rows[0].id; firstStored = await W.stored(firstId);
      check('B2', `the second try publishes: exactly one sale, three photos in order ${tag}`, rows.length === 1 && firstStored.status === 'PUBLISHED' && W.same(firstStored.photos, photos) && firstStored.start === W.iso(d1, '09:00') && firstStored.end === W.iso(d2, '16:00') && rows[0].notes === 'Park behind the barn.' && /Oak furniture/.test(rows[0].description), JSON.stringify({ count: rows.length, ...firstStored }));
      const v = await W.visit(anon, firstId); const html = await v.page.content();
      check('B2', `the public page has all three photos ${tag}`, v.status === 200 && photos.every((p) => html.includes(p)), photos.map((p) => `${p} ${html.includes(p)}`).join(' , '));
      await shoot(v.page, `B2-sale-page-${tag}`, { full: false }); await v.page.close();
    });

    await step('B3', `the next sale ${tag}`, async () => {
      // Two go on from the "is live" screen in the same tab, the others open the page anew.
      if (n % 2) { await page.evaluate(() => window.next.router.push('/organizer/dashboard')); await settle(page, 1500); await page.evaluate(() => window.next.router.push('/organizer/create-sale')); await settle(page, 1200); }
      else await open(ctx, '/organizer/create-sale', { page });
      await page.waitForFunction(() => /What kind of sale/.test(document.body.innerText), null, { timeout: 15000 });
      const title = await W.nameBox(page).inputValue();
      check('B3', `create-sale starts empty after publishing ${tag}`, title === '' && (await page.locator('[id^="sale-type-"][aria-checked="true"]').count()) === 0, `title "${title}"`);
      await shoot(page, `B3-empty-form-${tag}`, { full: false });
      await W.stepOne(page, { type: 'YARD', title: second }); await W.next(page);
      check('B3', `no address or dates of the first sale ${tag}`, (await page.locator('#address').inputValue()) === '' && (await page.getByLabel('Start date').inputValue()) === '');
      await W.place(page, { address: '77 Marigold Ln', city: 'Mattawan', zip: '49071' }); await W.dates(page, { start: W.day(27), end: W.day(27), opens: '08:00', closes: '12:00' }); await W.next(page);
      check('B3', `no photos of the first sale ${tag}`, (await W.shownPhotos(page)).length === 0);
      const own = await W.addPhotos(page, [W.photo(5)]); await W.next(page); await W.next(page); await W.publish(page); await W.live(page);
      const rows = await W.mine(role, second), s = rows[0] && (await W.stored(rows[0].id));
      check('B3', `the second sale is one sale of its own ${tag}`, rows.length === 1 && rows[0].id !== firstId && W.same(s.photos, own) && s.start === W.iso(W.day(27), '08:00') && s.status === 'PUBLISHED', JSON.stringify(s));
      check('B3', `the first sale kept its title, dates and photos ${tag}`, W.same(await W.stored(firstId), firstStored), JSON.stringify(await W.stored(firstId)));
      await page.close();
    });

    await step('B4', `edit-sale and photos ${tag}`, async () => {
      let e = await W.edit(ctx, firstId);
      await e.locator('#edit-title').fill(`${first} renamed`);
      const ok = await W.save(e); let s = await W.stored(firstId);
      check('B4', `only the title changed: photos stay ${tag}`, ok && s.title === `${first} renamed` && W.same({ ...s, title: '' }, { ...firstStored, title: '' }), JSON.stringify(s)); await e.close();
      e = await W.edit(ctx, firstId);
      const x = e.getByRole('button', { name: 'Remove cover photo' }); await x.scrollIntoViewIfNeeded();
      const seen = await x.evaluate((b) => getComputedStyle(b).opacity);
      check('B4c', `the remove button can be seen before it is touched ${tag}`, null, `opacity ${seen}`);
      await L.pix(e, `B4-cover-photo-${tag}`, e.locator('img[alt="Sale cover photo"]'));
      await x.hover().catch(() => {}); await x.click(); await e.waitForTimeout(1500);
      const now = (await W.stored(firstId)).photos;
      await L.pix(e, `B4-cover-removed-${tag}`, e.locator('img[alt="Sale cover photo"]'));
      const saved = await W.save(e); s = await W.stored(firstId);
      check('B4', `one photo removed and saved: only that one is gone ${tag}`, saved && W.same(s.photos, photos.slice(1)) && W.same({ ...s, title: '', photos: 0 }, { ...firstStored, title: '', photos: 0 }), `right after the click ${now.join(', ')} ; after Save ${s.photos.join(', ')}`); await e.close();
      e = await W.edit(ctx, firstId);
      const [chooser] = await Promise.all([e.waitForEvent('filechooser'), e.getByRole('button', { name: 'Change Photo' }).click()]);
      await chooser.setFiles([W.photo(4)]); await e.waitForTimeout(3500); await W.save(e);
      s = await W.stored(firstId);
      check('B4', `another cover: the other photo stays ${tag}`, s.photos.length === 2 && s.photos[1] === photos[2] && /^up/.test(s.photos[0]) && !photos.includes(s.photos[0]), s.photos.join(', ')); await e.close();
      const v = await W.visit(anon, firstId, async (p) => { const h = await p.content(); return h.includes(s.photos[0]) && !h.includes(photos[0]); });
      check('B4', `a visitor sees the changed photos ${tag}`, v.ok, `after ${v.seconds}s`); await L.pix(v.page, `B4-sale-page-after-edit-${tag}`); await v.page.close();
    });

    if (n === 1) await step('B5', 'the answer to the first save gets lost', async () => {
      const title = 'Lost Answer Sale', p = await ctx.newPage(); await W.listen(p); await open(ctx, '/organizer/create-sale', { page: p });
      let lost = 0;
      await p.route((u) => u.pathname === '/api/sales', async (r) => { if (r.request().method() === 'POST' && !lost++) { await r.fetch(); return r.abort(); } return r.fallback(); });
      await W.stepOne(p, { type: 'YARD', title }); await W.next(p); await W.place(p); await W.dates(p, { start: d1, end: d1 }); await W.next(p); await W.next(p); await W.next(p);
      await W.publish(p); await p.waitForTimeout(2500); await W.publish(p); await W.live(p);
      const rows = await W.mine(role, title);
      check('B5', 'connection lost after the server saved, then a second try (not asked for, for information)', null, `${rows.length} sales: ${rows.map((r) => r.status).join(', ')}`); await p.close();
    });
    await ctx.close(); await anon.close();
  }
});
