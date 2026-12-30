// PR 135: Earnings Breakdown and Refund History on Payouts, from 360 to 1440, with cheap and dear items and a name of 80 letters.
const L = require('../lib.cjs');
const { flat, watched, rowFaults, dialogReads } = require('../people.cjs');
const { db, H, CONFIGS, context, settle, check, step, main, signIn, overflow, expected } = L;
L.VIEWS.desk.width = 1440;
expected.push(/^500 GET \/api\/geocode\?/);
const EARN = 'table[aria-label="Earnings by item"]', HIST = '[data-qa-hist]';
const WIDTHS = { desk: [1440, 1024, 820, 768], phone: [390, 360] };
const PRICES = [40, 1480.5, 12480.5];
const eighty = (s) => s.padEnd(80, ' and a matching stool').slice(0, 80);
const usd = (n) => `$${n.toFixed(2)}`;
/** The refund history has no name of its own in the page, so it is marked here by its heading. */
const mark = (page) => page.evaluate(() => { const h = [...document.querySelectorAll('h2')].find((e) => /Refund History/i.test(e.innerText)); h.parentElement.querySelector('table')?.setAttribute('data-qa-hist', ''); });

main(async () => {
  for (const [i, [view, theme]] of CONFIGS.entries()) {
    const n = i + 1, tag = `${view}-${theme}`, piano = `qa-rt-grand${n}`, name = eighty(`Grand Piano ${n} With Its Bench, Sheet Music, Humidity Control And Restoration Papers`), back = eighty(`Upright Piano ${n} With Its Bench, Sheet Music, Humidity Control And Restoration Papers`);
    const sale = await db.sale.findUnique({ where: { id: `cqartopen${n}`.padEnd(25, '0') } });
    await db.item.update({ where: { id: piano }, data: { title: name } });
    const gone = async (key, title, extra) => { await db.item.create({ data: { id: `qa-hist-${key}${n}`, title, description: title, saleId: sale.id, organizerId: sale.organizerId, price: 40, category: 'Furniture', condition: 'GOOD', photoUrls: [], status: 'AVAILABLE', draftStatus: 'PUBLISHED', embedding: [] } }); await db.purchase.create({ data: { id: `qa-histbuy-${key}${n}`, amount: 40, status: 'REFUNDED', userId: `qa-buyer${n}`, itemId: `qa-hist-${key}${n}`, saleId: sale.id, processor: 'SQUARE', squarePaymentId: `qa-histpay-${key}${n}`, createdAt: new Date(Date.now() - 24 * H), refundedAt: new Date(Date.now() - H), refundInitiatedBy: 'organizer', ...extra } }); };
    await gone('up', back, { refundedAmount: 40 });
    await db.purchase.update({ where: { id: `qa-rtbuy-linen${n}` }, data: { shippingAddressLine1: '4120 North Old Mill Creek Orchard Road', shippingAddressLine2: 'Apartment 1204', shippingCity: 'Grand Rapids', shippingState: 'MI', shippingZip: '49503', deliveryMethod: 'SHIP' } }).catch((e) => console.log('no shipping row', e.message.split('\n').pop()));
    await step('P0', `payouts ${tag}`, async () => {
      await (await signIn(`seller${n}`, view, theme)).ctx.close();
      const ctx = await context(view, theme, `seller${n}`), page = await watched(ctx, '/organizer/payouts');
      for (const price of PRICES) {
        await db.purchase.update({ where: { id: `qa-rtbuy-grand${n}` }, data: { amount: price, platformFeeAmount: Math.round(price * 7.5) / 100 } });
        await db.purchase.update({ where: { id: `qa-histbuy-up${n}` }, data: { amount: price, refundedAmount: price } });
        await page.reload(); await page.locator(EARN).waitFor({ timeout: 25000 }); await page.getByRole('heading', { name: 'Refund History' }).waitFor(); await settle(page); await mark(page);
        for (const width of WIDTHS[view]) await step('P1', `${usd(price)} at ${width} ${tag}`, async () => {
          await page.setViewportSize({ width, height: L.VIEWS[view].height === 844 ? 844 : 900 }); await page.waitForTimeout(350);
          const r = await rowFaults(page, EARN), p = r.rows.find((x) => x.name === name), wide = await overflow(page), items = r.rows.filter((x) => x.button);
          const net = usd(Math.round((price - Math.max(price * 0.075, 0.75)) * 100) / 100), small = items.filter((x) => x.button[0] < 44 || x.button[1] < 44);
          check('P1', `Earnings at ${width}, dearest ${usd(price)}: whole names and figures, nothing overlaps or is covered, no sideways scroll ${tag}`, items.length > 10 && !r.faults.length && !wide && !!p && p.texts.includes(usd(price)), `${items.length} items as ${p?.blocks ? 'blocks' : 'columns'} ; ${JSON.stringify(p?.texts)} ; ${wide || 'page fits'} ; ${r.faults.slice(0, 6).join(' | ') || 'no fault'}`);
          check('P2', `every Refund button is at least 44 by 44 at ${width}, ${usd(price)} ${tag}`, items.length > 10 && !small.length, `smallest ${Math.min(...items.map((x) => x.button[0]))} x ${Math.min(...items.map((x) => x.button[1]))}`);
          check('P1', `price, fee and net agree and are named at ${width}, ${usd(price)} ${tag}`, !!p && Math.abs(Number(p.texts.at(-2).slice(1)) - Number(net.slice(1))) < 0.011 && (p.blocks ? /"Price".*"Platform fee".*"Net"/.test(p.labels.join()) : !p.labels.length), `net ${p?.texts.at(-2)}, wanted ${net} ; ${p?.labels.join(', ')}`);
          await L.pix(page, `P1-earnings-${width}-${Math.floor(price)}-${tag}`, page.locator(`${EARN} tbody tr`).filter({ hasText: name }).first());
          // The dialog of this very item.
          await page.locator(`${EARN} tbody tr`).filter({ hasText: name }).getByRole('button', { name: `Refund ${name}` }).click();
          const box = page.locator('div.fixed.inset-0').filter({ has: page.getByRole('heading', { name: 'Confirm Refund' }) }).last(); await box.waitFor({ timeout: 5000 });
          const inner = await box.locator('> div').boundingBox(), said = flat(await box.innerText()), h = page.viewportSize().height;
          const cut = await box.evaluate((e) => [...e.querySelectorAll('*')].filter((x) => x.scrollWidth > x.clientWidth + 1 && x.clientWidth).map((x) => x.innerText.slice(0, 30)));
          check('P3', `Refund opens the dialog of this item with its whole name and amount, inside the screen at ${width}, ${usd(price)} ${tag}`, said.includes(`Refund ${usd(price)} for ${name}`) && inner.x >= 0 && inner.x + inner.width <= width && inner.y >= 0 && inner.y + inner.height <= h && !cut.length, `${said} ; ${Math.round(inner.width)}x${Math.round(inner.height)} ; ${cut.join(' | ')}`);
          if (price === 12480.5) { await L.pix(page, `P3-dialog-${width}-${tag}`); await dialogReads(page, 'P3', `the dialog can be read at ${width} ${tag}`, [/^Confirm Refund/, /^Cancel/]); }
          await box.getByRole('button', { name: 'Cancel' }).click(); await box.waitFor({ state: 'detached', timeout: 5000 });
          // The refund history below.
          const f = await rowFaults(page, HIST), u = f.rows.find((x) => x.name === back);
          check('P4', `Refund History at ${width}, ${usd(price)}: whole names and figures, nothing overlaps, no sideways scroll ${tag}`, f.rows.length >= 2 && !f.faults.length && !!u && u.texts.filter((t) => t === usd(price)).length === 2, `${f.rows.length} rows ; ${JSON.stringify(u?.texts)} ; ${f.faults.slice(0, 6).join(' | ') || 'no fault'}`);
          await L.pix(page, `P4-history-${width}-${Math.floor(price)}-${tag}`, page.locator(`${HIST} tbody tr`).filter({ hasText: back }).first());
        });
      }
      check('P3', `opening and cancelling refunded nothing ${tag}`, !page.sent.length && (await db.purchase.findUnique({ where: { id: `qa-rtbuy-grand${n}` } })).status === 'PAID', page.sent.join());
      await L.readable(page, 'P5', `the earnings can be read ${tag}`, EARN, [/^Refund$/, /^\$12480\.50/]);
      const faint = (await L.contrast(page, HIST)).filter((c) => c.ratio < c.need - 0.05); // these colours are from before this change
      check('P5n', `faint text in the refund history ${tag}`, null, faint.map((c) => `${c.ratio} "${c.s}" [${c.cls}]`).join(' | ') || 'none');
      // A name without a single space, and a card typed in by hand: its fee stands under the refunded amount.
      await db.item.update({ where: { id: piano }, data: { title: 'X'.repeat(80) } });
      await gone('key', `Keyed Card Mirror ${n}`, { amount: 1480.5, refundedAmount: 1480.5, cnpSurchargeCents: 5182 });
      await page.reload(); await page.locator(EARN).waitFor({ timeout: 25000 }); await settle(page); await mark(page);
      for (const width of WIDTHS[view]) {
        await page.setViewportSize({ width, height: page.viewportSize().height }); await page.waitForTimeout(350);
        const r = await rowFaults(page, EARN, ['XXXX']), f = await rowFaults(page, HIST, ['Keyed Card']), wide = await overflow(page);
        check('P6', `a name of 80 letters without a space stays inside at ${width} ${tag}`, r.rows.length === 1 && !r.faults.length && !wide, `${wide || 'page fits'} ; ${r.faults.join(' | ') || 'no fault'}`);
        check('P7', `Refund History with a returned Card-not-present fee at ${width} ${tag}`, f.rows.length === 1 && !f.faults.length, `${JSON.stringify(f.rows[0]?.texts)} ; ${f.faults.join(' | ') || 'no fault'}`);
        if (width < 830) { await L.pix(page, `P6-one-word-${width}-${tag}`, page.locator(`${EARN} tbody tr`).filter({ hasText: 'XXXX' }).first()); await L.pix(page, `P7-history-fee-${width}-${tag}`, page.locator(`${HIST} tbody tr`).filter({ hasText: 'Keyed Card' }).first()); }
      }
      for (const width of WIDTHS[view]) { await page.setViewportSize({ width, height: page.viewportSize().height }); await page.evaluate(() => scrollTo(0, 0)); await L.shoot(page, `P8-top-${width}-${tag}`, { full: false }); }
      await ctx.close();
    });
  }
});
