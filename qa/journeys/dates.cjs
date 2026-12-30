// A. One-day sale, hours per day, and dates that stay put when only the title changes.
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
L.expected.push(/^500 GET \/api\/geocode\?/); // an outside address look-up, cut off here
const { db, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn } = L;
main(async () => {
  let n = 0;
  for (const [view, theme] of CONFIGS) {
    n += 1;
    const role = `org${n}`, tag = `${view}-${theme}`, D = W.day(10 + n);
    await step('A0', `sign in ${tag}`, async () => { const { ctx } = await signIn(role, view, theme); check('A0', `organizer signs in ${tag}`, true); await ctx.close(); });
    const ctx = await context(view, theme, role);
    const anon = await context(view, theme);

    await step('A1', `one-day sale ${tag}`, async () => {
      const title = `Quince Hollow One Day Sale ${n}`;
      const page = await ctx.newPage(); await W.listen(page); await open(ctx, '/organizer/create-sale', { page });
      await W.stepOne(page, { type: 'YARD', title });
      await shoot(page, `create-step1-${tag}`, { full: false });
      await W.next(page);
      await W.place(page);
      await W.dates(page, { start: D, end: D, opens: '14:00', closes: '10:00' });
      await W.next(page);
      const alert = await page.locator('main [role="alert"]').allInnerTexts();
      await shoot(page, `A1-end-before-start-${tag}`, { full: false, at: 'main [role="alert"]' });
      const stuck = await W.heading(page);
      check('A1', `closing before opening on one day is refused with a clear message ${tag}`, /When and where/.test(stuck) && alert.some((a) => /Closing time must be after opening time/.test(a)) && (await W.mine(role, title)).length === 0, `still on "${stuck}" ; under the hours: ${alert.join(' / ')} ; pop-up: ${(await W.said(page)).match(/Please fix the dates[^|]*/)?.[0]}`);
      await W.dates(page, { start: D, end: D, opens: '10:00', closes: '14:30' });
      check('A1', `the message goes away once the hours are right ${tag}`, (await page.locator('main [role="alert"]').count()) === 0);
      await shoot(page, `A1-one-day-dates-${tag}`, { full: false, at: 'input[type="date"]' });
      await W.next(page);
      check('A1', `one-day dates let the organizer go on ${tag}`, /Photos of the sale/.test(await W.heading(page)), await W.heading(page));
      await W.next(page); await W.next(page);
      const review = await text(page);
      check('A1', `the review shows one day with its hours ${tag}`, new RegExp(`${W.long(D).slice(0, 3)}, .* · 10:00 AM to 2:30 PM`).test(review) && !/ to \w{3}, /.test(review.match(/Dates\s*\n(.*)/i)?.[1] || ''), review.match(/Dates\s*\n(.*)/i)?.[1]);
      await shoot(page, `A1-review-${tag}`, { full: false });
      await W.publish(page); await W.live(page);
      const top = await page.evaluate(() => { const r = [...document.querySelectorAll('h1')].find((h) => /is live/.test(h.innerText))?.getBoundingClientRect(); return r ? [Math.round(r.top), innerHeight, Math.round(scrollY)] : null; });
      check('A1c', `the "is live" message is on the screen after publishing ${tag}`, !!top && top[0] > 60 && top[0] < top[1] - 60, top ? `heading at ${top[0]} of ${top[1]}, page scrolled ${top[2]}` : 'no heading');
      await shoot(page, `A1-live-${tag}`, { full: false });
      const all = await W.mine(role, title); const s = await W.stored(all[0].id);
      check('A1', `stored once, one day, right hours, published ${tag}`, all.length === 1 && s.start === W.iso(D, '10:00') && s.end === W.iso(D, '14:30') && s.status === 'PUBLISHED' && all[0].city === 'Paw Paw' && all[0].state === 'MI', JSON.stringify({ count: all.length, ...s, city: all[0].city, state: all[0].state }));
      const v = await W.visit(anon, all[0].id, async (p) => /When/.test(await p.content()));
      const box = await W.when(v.page), body = await text(v.page);
      // What a search engine is sent: the page as it leaves the server.
      const html = await (await anon.request.get(`${L.BASE}/sales/${all[0].id}`)).text();
      const ld = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1])).find((x) => x['@type'] === 'Event');
      check('A1', `a visitor sees the one day and its hours ${tag}`, v.status === 200 && box.includes(W.long(D)) && /10:00 AM – 2:30 PM/.test(box) && !box.includes('→') && box.split(W.long(D)).length === 2 && body.includes('Paw Paw'), `HTTP ${v.status} ; ${box}`);
      check('A1', `search data says the same day and hours ${tag}`, ld?.startDate === `${D}T10:00:00-05:00` && ld?.endDate === `${D}T14:30:00-05:00`, `${ld?.startDate} to ${ld?.endDate}`);
      await shoot(v.page, `A1-sale-page-top-${tag}`, { full: false });
      await L.pix(v.page, `A1-sale-page-when-${tag}`, v.page.getByText('When', { exact: true }).locator('visible=true').first());
      await page.close(); await v.page.close();
    });

    await step('A2', `three days with hours of their own ${tag}`, async () => {
      const title = `Quince Hollow Three Day Sale ${n}`, days = [W.day(16), W.day(17), W.day(18)];
      const hours = [['09:00', '13:00'], ['11:30', '16:00'], ['18:00', '21:15']];
      const page = await ctx.newPage(); await W.listen(page); await open(ctx, '/organizer/create-sale', { page });
      const blank = [await W.nameBox(page).inputValue(), await page.locator('[id^="sale-type-"][aria-checked="true"]').count()];
      check('A2', `the form is empty after the last sale was published ${tag}`, blank[0] === '' && blank[1] === 0, JSON.stringify(blank));
      await W.stepOne(page, { type: 'ESTATE', title }); await W.next(page); await W.place(page);
      await W.dates(page, { start: days[0], end: days[2] });
      await page.getByRole('switch', { name: 'Same hours each day' }).click();
      const rows = page.locator('main [role="group"]');
      for (let i = 0; i < 3; i++) { const t = rows.nth(i).locator('input[type="time"]'); await t.nth(0).fill(hours[i][0]); await t.nth(1).fill(hours[i][1]); }
      await page.keyboard.press('Tab');
      await shoot(page, `A2-hours-per-day-${tag}`, { full: false, at: rows.nth(1) });
      await W.next(page); await W.next(page); await W.next(page);
      const review = (await text(page)).match(/Dates\s*\n([\s\S]*?)\n\s*(📍|Location)/i)?.[1] || '';
      check('A2', `the review lists each day's hours ${tag}`, /9:00 AM to 1:00 PM/.test(review) && /11:30 AM to 4:00 PM/.test(review) && /6:00 PM to 9:15 PM/.test(review), review.replace(/\n/g, ' | '));
      await W.publish(page); await W.live(page); await page.close();
      const [row] = await W.mine(role, title); let s = await W.stored(row.id);
      const want = days.map((d, i) => `${W.iso(d, hours[i][0])}/${W.iso(d, hours[i][1])}`);
      check('A2', `each day's hours are stored ${tag}`, W.same(s.days, want) && s.start === W.iso(days[0], '09:00') && s.end === W.iso(days[2], '21:15'), JSON.stringify(s));
      let v = await W.visit(anon, row.id); let box = await W.when(v.page);
      const shown = days.map((d) => W.long(d));
      check('A2', `a visitor sees three days with their hours ${tag}`, shown.every((d) => box.includes(d)) && ['9:00 AM – 1:00 PM', '11:30 AM – 4:00 PM', '6:00 PM – 9:15 PM'].every((h) => box.includes(h)), box);
      await L.pix(v.page, `A2-sale-page-when-${tag}`, v.page.getByText('When', { exact: true }).locator('visible=true').first()); await v.page.close();
      // Reopened in edit-sale.
      const e = await W.edit(ctx, row.id);
      const got = await e.locator('form [role="group"]').evaluateAll((g) => g.map((x) => [...x.querySelectorAll('input[type="time"]')].map((i) => i.value)).filter((x) => x.length));
      check('A2', `edit-sale shows the hours of each day ${tag}`, W.same(got, hours) && !(await e.getByLabel('Same hours each day').isChecked()) && (await e.locator('#edit-startDate').inputValue()) === days[0] && (await e.locator('#edit-endDate').inputValue()) === days[2], JSON.stringify(got));
      await shoot(e, `A2-edit-hours-${tag}`, { full: false, at: '#edit-startDate' });
      await e.locator('form [role="group"]').nth(1).locator('input[type="time"]').nth(1).fill('17:45'); await e.keyboard.press('Tab');
      const ok = await W.save(e); s = await W.stored(row.id); want[1] = `${W.iso(days[1], '11:30')}/${W.iso(days[1], '17:45')}`;
      check('A2', `a changed closing time of day two is saved, the rest stays ${tag}`, ok && W.same(s.days, want), JSON.stringify(s.days)); await e.close();
      v = await W.visit(anon, row.id, async (p) => /11:30 AM – 5:45 PM/.test(await W.when(p))); box = await W.when(v.page);
      check('A2', `a visitor sees the new closing time ${tag}`, v.ok && box.includes('9:00 AM – 1:00 PM') && box.includes('6:00 PM – 9:15 PM'), `after ${v.seconds}s: ${box}`); await v.page.close();
    });

    await step('A3', `evening hours, title only ${tag}`, async () => {
      // The second organizer sits in another time zone than the sale.
      const editor = n === 2 ? await context(view, theme, role, { timezoneId: 'America/Los_Angeles' }) : ctx;
      for (const kind of ['evening', 'evedays']) {
        const id = `cqa${kind}${n}`.padEnd(25, '0'), before = await W.stored(id);
        const e = await W.edit(editor, id);
        if (kind === 'evening') await shoot(e, `A3-evening-edit-${tag}`, { full: false, at: '#edit-startDate' });
        await e.locator('#edit-title').fill(`${before.title} renamed`);
        const ok = await W.save(e); const after = await W.stored(id);
        check('A3', `${kind}: only the title changed ${tag}${n === 2 ? ' (browser in Los Angeles)' : ''}`, ok && after.title === `${before.title} renamed` && W.same({ ...after, title: '' }, { ...before, title: '' }), `before ${before.start} to ${before.end} ${before.days.join(' , ')} ; after ${after.start} to ${after.end} ${after.days.join(' , ')} ; photos ${after.photos.length}`);
        await e.close();
        const v = await W.visit(anon, id); console.log('EVENING', kind, tag, await W.when(v.page)); if (kind === 'evening') await L.pix(v.page, `A3-evening-sale-page-${tag}`, v.page.getByText('When', { exact: true }).locator('visible=true').first()); await v.page.close();
      }
      if (editor !== ctx) await editor.close();
    });

    await step('A4', `edit-sale refuses a backwards day ${tag}`, async () => {
      const [row] = await W.mine(role, `Quince Hollow One Day Sale ${n}`), before = await W.stored(row.id);
      const e = await ctx.newPage(); await W.listen(e); await W.edit(ctx, row.id, e);
      check('A4', `a one-day sale reopens with its day and hours ${tag}`, W.same([await e.locator('#edit-startDate').inputValue(), await e.locator('#edit-endDate').inputValue(), await e.locator('#edit-startTime').inputValue(), await e.locator('#edit-endTime').inputValue()], [D, D, '10:00', '14:30']));
      await e.locator('#edit-endTime').fill('08:00'); await e.keyboard.press('Tab');
      await e.getByRole('button', { name: 'Save Changes' }).first().click(); await e.waitForTimeout(1500);
      const alert = (await e.locator('form [role="alert"]').allInnerTexts()).join(' / ');
      check('A4', `edit-sale refuses closing before opening, nothing is saved ${tag}`, /Closing time must be after opening time/.test(alert) && /edit-sale/.test(e.url()) && W.same(before, await W.stored(row.id)), `${alert} ; pop-up: ${(await W.said(e)).match(/Please fix the dates[^|]*/)?.[0]}`);
      await shoot(e, `A4-edit-refused-${tag}`, { full: false, at: '#edit-endTime' }); await e.close();
    });
    await ctx.close(); await anon.close();
  }
});
