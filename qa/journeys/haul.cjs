// PR 135: Share Your Haul finds what the shopper bought, links it by name and posts.
const path = require('path');
const L = require('../lib.cjs');
const W = require('../wizard.cjs');
const { flat, watched, toasts } = require('../people.cjs');
const { db, H, OUT, CONFIGS, context, open, settle, text, shoot, check, step, main, signIn, overflow, expected } = L;
expected.push(/^500 GET \/api\/geocode\?/);
main(async () => {
  for (const [i, [view, theme]] of CONFIGS.entries()) {
    const n = i + 1, tag = `${view}-${theme}`, vase = `Blue Glass Vase ${n}`, brass = `Brass Candle Holders ${n}`, chair = `Oak Rocking Chair ${n}`, caption = `Three finds from Lilac Lane, number ${n}.`;
    await step('U1', `share a haul ${tag}`, async () => {
      await db.purchase.update({ where: { id: `qa-rtbuy-linen${n}` }, data: { status: 'REFUNDED', refundedAmount: 35, refundedAt: new Date() } }); // the third item of the same cart was given back
      await (await signIn(`buyer${n}`, view, theme)).ctx.close();
      const ctx = await context(view, theme, `buyer${n}`), page = await watched(ctx, '/shopper/haul-posts'), asked = [];
      page.on('request', (r) => { if (/\/receipts\/my-receipts/.test(r.url())) asked.push(r.url()); });
      await page.getByRole('link', { name: 'Share Your Haul' }).first().click(); await page.waitForURL(/haul-posts\/create/, { timeout: 20000 }); await page.getByRole('heading', { name: 'Share Your Haul' }).waitFor(); await settle(page);
      const box = page.locator('#itemSearch'), list = page.locator('#itemSearch').locator('xpath=../..').locator('ul button'), menu = box.locator('xpath=../..').locator('div.absolute');
      const find = async (words) => { await box.click(); await box.fill(''); await box.pressSequentially(words, { delay: 25 }); await menu.waitFor({ timeout: 8000 }); await menu.getByText('Searching...').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {}); await page.waitForTimeout(250); return { hits: (await list.allInnerTexts()).map((x) => x.trim()), said: flat(await menu.innerText()) }; };
      const a = await find('rocking');
      check('U1', `a bought item is found ${tag}`, a.hits.join() === chair, a.said);
      await shoot(page, `U1-found-${tag}`, { full: false, at: '#itemSearch' });
      await L.readable(page, 'U1', `the list can be read ${tag}`, 'div.absolute.top-full', [/Oak Rocking/]);
      await list.first().click(); await page.getByText('Linked items:').waitFor({ timeout: 4000 });
      check('U1', `it is linked by its name ${tag}`, new RegExp(`Linked items: \\| ${chair}`).test(flat(await text(page))) && !/qa-rt-/.test(await text(page)));
      const b = await find('CANDLE');
      check('U2', `the second item of a cart of three is found, capitals or not ${tag}`, b.hits.join() === brass, b.said);
      await list.first().click(); await page.waitForTimeout(200);
      const v = await find('vase'); check('U2', `and the first one of that cart ${tag}`, v.hits.join() === vase, v.said);
      await list.first().click(); await page.waitForTimeout(200);
      const c = await find('tablecloth'); check('U3', `the refunded item of that cart is not found ${tag}`, !c.hits.length && /No items found in your purchases/.test(c.said), c.said);
      await shoot(page, `U3-refunded-not-found-${tag}`, { full: false, at: '#itemSearch' });
      const d = await find('Refunded Stool'); check('U3', `nor a refunded purchase of its own ${tag}`, !d.hits.length && /No items found/.test(d.said), d.said);
      const e = await find('anvil'); check('U3', `nor what somebody else bought ${tag}`, !e.hits.length && /No items found/.test(e.said), e.said);
      const again = await find('rocking'); check('U3', `a linked item cannot be linked twice ${tag}`, /✓ Added/.test(again.said) && (await list.first().isDisabled()), again.said);
      await box.fill('');
      check('U3', `the purchases are loaded once ${tag}`, asked.length === 1, `${asked.length}`);
      await page.getByRole('button', { name: `Remove ${vase}` }).click(); await page.waitForTimeout(200);
      const linked = flat(await text(page)).match(/Linked items: \|(.*?)(Post Haul|Search your)/)?.[1] || '';
      check('U4', `one can be taken off again ${tag}`, linked.includes(chair) && linked.includes(brass) && !linked.includes(vase), linked);
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Upload Photo' }).click()]);
      await chooser.setFiles(path.join(OUT, 'photo-2.jpg')); await page.getByRole('button', { name: 'Change Photo' }).waitFor({ timeout: 15000 });
      await page.locator('#caption').fill(caption); await settle(page);
      const wide = await overflow(page); check('U4', `the form does not scroll sideways ${tag}`, !wide, wide || '');
      await shoot(page, `U4-ready-to-post-${tag}`, { full: true, at: page.getByText('Linked items:') });
      await page.getByRole('button', { name: 'Post Haul' }).click(); await page.waitForTimeout(500); const said = await toasts(page);
      await page.waitForURL((u) => u.pathname === '/shopper/haul-posts', { timeout: 20000 }); await page.getByText(caption).waitFor({ timeout: 15000 }); await settle(page);
      const row = await db.uGCPhoto.findMany({ where: { userId: `qa-buyer${n}`, isHaulPost: true } });
      check('U5', `posted once, with both items ${tag}`, row.length === 1 && [...row[0].linkedItemIds].sort().join() === [`qa-rt-brass${n}`, `qa-rt-one${n}`].sort().join() && row[0].caption === caption && page.sent.join() === 'POST 201', `${JSON.stringify(row.map((r) => [r.linkedItemIds, r.caption, r.photoUrl]))} ; ${page.sent.join()} ; ${said.join(' / ')} ; ${(await W.said(page)).match(/Haul posted[^|]*/)?.[0]}`);
      await page.reload(); await page.getByText(caption).waitFor({ timeout: 15000 }); await settle(page);
      const post = flat(await page.locator('div.shadow-md').filter({ hasText: caption }).first().innerText());
      check('U5', `the post is on the page, with "2 items", also after a reload ${tag}`, /Items tagged: \| 2 items/.test(post), post);
      await shoot(page, `U5-posted-${tag}`, { full: false, at: page.getByText(caption).first() });
      // The purchases do not load.
      if (i === 0 || i === 3) {
        const p2 = await context(view, theme, `buyer${n}`).then((x) => open(x, '/shopper/haul-posts/create')); await p2.route('**/api/receipts/my-receipts', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{}' })); expected.push(/^503 GET \/api\/receipts\/my-receipts/);
        await p2.locator('#itemSearch').fill('rocking'); const m = p2.locator('#itemSearch').locator('xpath=../..').locator('div.absolute'); await m.getByText(/could not be loaded/).waitFor({ timeout: 20000 }).catch(() => {});
        check('U6', `when the purchases do not load the list says so ${tag}`, /Your purchases could not be loaded\. Please try again\./.test(await m.innerText()), flat(await m.innerText())); await L.pix(p2, `U6-not-loaded-${tag}`, '#itemSearch'); await p2.context().close();
      }
      await ctx.close();
    });
  }
});
