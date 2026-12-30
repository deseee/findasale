// Photo search in the search bar. The picture service is a stand-in on the test server (qa/outside.cjs); the route, its
// limits, the item search and the whole page are the real ones.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const L = require('../lib.cjs');
const { db, H, OUT, CONFIGS, context, open, settle, shoot, check, step, main, text, signIn, pix, readable, expected } = L;
expected.push(/^50[03] POST \/api\/search\/visual/); // the service that is down, and photo search switched off
const PHOTO = path.join(OUT, 'photo-1.jpg'), LAMP = 'Brass Desk Lamp', GOLD = 'Gold Pocket Watch';
const say = (x) => fs.writeFileSync(path.join(OUT, 'vision.json'), JSON.stringify(x));
const asked = () => { try { return fs.readFileSync(path.join(OUT, 'vision.log'), 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } };
const cam = (page) => page.getByRole('button', { name: 'Search by photo' });
const flat = (s) => String(s).replace(/\s*\n+\s*/g, ' | ');
const choose = async (page, file, key) => { const [c] = await Promise.all([page.waitForEvent('filechooser', { timeout: 8000 }), key ? page.keyboard.press(key) : cam(page).click()]); const accept = await c.element().getAttribute('accept'); if (file) await c.setFiles(file); return { accept, many: c.isMultiple() }; };
const done = (page) => page.waitForFunction(() => /Results for your photo|could not be searched|Please choose a photo|larger than 10 MB/.test(document.body.innerText), null, { timeout: 15000 }).then(() => page.waitForTimeout(500), () => {});
const alert = (page) => page.locator('main [role="alert"]').allInnerTexts().then((a) => a.join(' / '));
const found = (page) => page.locator('main a[href^="/items/"]').evaluateAll((a) => a.map((x) => x.getAttribute('href').split('/').pop()));

main(async () => {
  for (const r of ['new', 'payer']) await step('13-setup', `sign in ${r}`, async () => { const { ctx } = await signIn(r); await ctx.close(); });
  await db.item.update({ where: { id: 'qa-draft-gold' }, data: { draftStatus: 'PUBLISHED', rarity: 'LEGENDARY', isLegendary: true, createdAt: new Date() } }); await db.item.update({ where: { id: 'qa-draft-gold' }, data: { legendaryVisibleAt: new Date(Date.now() + 11 * H) } });
  await db.item.update({ where: { id: 'qa-lamp' }, data: { photoUrls: ['https://res.cloudinary.com/qa/image/upload/v1/findasale/seed2.jpg'] } });
  const big = path.join(OUT, 'big.jpg'); fs.writeFileSync(big, Buffer.concat([fs.readFileSync(PHOTO), Buffer.alloc(11 * 1024 * 1024)])); fs.writeFileSync(path.join(OUT, 'note.txt'), 'not a photo');

  // Signed out in two of them, signed in in the other two. A visitor has eight photo searches a day here: four each.
  for (const [view, theme] of CONFIGS) await step('13.1', `photo search (${view} ${theme})`, async () => {
    const role = (view === 'desk') === (theme === 'light') ? '' : 'new', tag = `${view}-${theme}`, who = role ? 'member' : 'visitor';
    const ctx = await context(view, theme, role); const page = await open(ctx, '/search');
    const g = await page.evaluate(() => { const b = document.querySelector('button[aria-label="Search by photo"]'), i = document.querySelector('main form input[name="q"]'), s = [...document.querySelectorAll('main form button[type="submit"]')].pop(); const r = (e) => { const x = e.getBoundingClientRect(); return { l: x.left, r: x.right, t: x.top, b: x.bottom, w: x.width, h: x.height }; }; return b && { cam: r(b), field: r(i), submit: r(s), pad: parseFloat(getComputedStyle(i).paddingRight), color: getComputedStyle(b).color }; });
    check('13.1', `the camera button sits inside the search field, big enough for a finger, clear of the text and of Search (${tag})`, !!g && g.cam.w >= 44 && g.cam.h >= 44 && g.cam.l >= g.field.l && g.cam.r <= g.field.r + 1 && g.cam.t >= g.field.t - 1 && g.cam.b <= g.field.b + 1 && g.pad >= g.field.r - g.cam.l && g.submit.l >= g.field.r && g.submit.r <= L.VIEWS[view].width, JSON.stringify(g));
    await page.locator('main form input[name="q"]').blur(); await page.waitForTimeout(400); await shoot(page, `camera-button-${tag}`, { full: false });
    say({ labels: ['Lamp'], wait: 3500 }); const n0 = asked().length; const c = await choose(page, PHOTO); await page.waitForTimeout(900);
    const busy = await text(page), img = await page.locator('img[alt="The photo you chose"]').evaluate((i) => ({ w: i.naturalWidth, shown: i.getBoundingClientRect().width })).catch(() => null);
    check('13.1', `it opens the choice of one picture and shows it while it looks (${tag})`, c.accept === 'image/*' && !c.many && /Looking for items like this/.test(busy) && img?.w > 0 && img.shown > 40 && (await cam(page).isDisabled()), `${JSON.stringify(c)} ; preview ${JSON.stringify(img)} ; button off while it looks ${await cam(page).isDisabled()}`); await pix(page, `camera-looking-${tag}`);
    await done(page); const t = await text(page), ids = await found(page), log = asked();
    check('13.1', `the results are the items that look like it (${tag})`, /Results for your photo/.test(t) && /Found 1 item matching your photo/.test(t) && t.includes(LAMP) && ids.length === 1 && ids[0] === 'qa-lamp' && log.length === n0 + 1 && log.at(-1).bytes === fs.statSync(PHOTO).size, `${flat((t.match(/Results for your photo[\s\S]{0,400}/) || [''])[0])} ; the server sent ${JSON.stringify(log.at(-1))} of ${fs.statSync(PHOTO).size} bytes on`);
    await shoot(page, `camera-results-${tag}`, { full: false }); await readable(page, '13.1', `the photo results are readable (${tag})`, 'main');
    await page.getByRole('button', { name: 'Clear', exact: true }).first().click(); await page.waitForTimeout(400); const cleared = await text(page);
    check('13.1', `Clear takes the photo and its results away (${tag})`, !/Results for your photo|matching your photo|Visual Search/.test(cleared) && !(await found(page)).length && !(await page.locator('img[alt="The photo you chose"]').count()), flat(cleared.slice(0, 200)));
    say({ labels: ['Zeppelin'] }); await choose(page, PHOTO); await done(page); const none = await text(page); // the same file again
    check('13.1', `nothing found is said plainly (${tag})`, /No items found matching your photo\. Try searching by text\./.test(none), flat((none.match(/Results for your photo[\s\S]{0,300}/) || [none.slice(0, 200)])[0])); await shoot(page, `camera-nothing-found-${tag}`, { full: false }); await readable(page, '13.1', `"nothing found" is readable (${tag})`, 'main');
    say({ labels: ['x'], fail: true }); await choose(page, PHOTO); await done(page); const down = await text(page); check('13.1', `the picture service is down: it says so, and not that nothing matches (${tag})`, /Photo search isn't working right now\. Please try again later, or search by text\./.test(down) && !/No items found matching|Found \d+ item/.test(down), flat((down.match(/(Results for your photo|This photo could)[\s\S]{0,260}/) || [''])[0])); await pix(page, `camera-service-down-${tag}`);
    // An answer the server gives only when something else breaks, so this one reply is made up in the browser.
    await page.route('**/api/search/visual', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Visual search failed"}' })); await choose(page, PHOTO); await done(page); await page.unroute('**/api/search/visual'); const bad = await alert(page), left = await text(page);
    check('13.1', `a photo that could not be looked at gets a message, and the old results are gone (${tag})`, /Photo search isn't working right now\. Please try again later, or search by text\./.test(bad) && /This photo could not be searched\./.test(left) && !/No items found matching/.test(left), bad); await shoot(page, `camera-failed-${tag}`, { full: false }); await readable(page, '13.1', `the message is readable (${tag})`, 'main form');
    const calls = asked().length; await choose(page, path.join(OUT, 'note.txt')); await page.waitForTimeout(500); const m1 = await alert(page); await choose(page, big); await page.waitForTimeout(700); const m2 = await alert(page);
    check('13.1', `a file that is no picture and one over 10 MB are refused at once (${tag})`, /Please choose a photo\./.test(m1) && /larger than 10 MB/.test(m2) && asked().length === calls, `${m1} ; ${m2}`); await pix(page, `camera-too-large-${tag}`);
    // With a text search on the page as well.
    say({ labels: ['Lamp', 'Oak'] }); await open(ctx, '/search?q=vase', { page }); await choose(page, PHOTO); await done(page); const both = await text(page);
    check('13.1', `with a text search open, the photo results come first and the text search goes on below (${tag})`, /Found 2 items matching your photo/.test(both) && /Or continue with your text search/.test(both), flat((both.match(/Found[^\n]*/g) || []).join(' ; '))); await shoot(page, `camera-with-text-${tag}`, { full: false });
    // a new text search from here
    const q = page.locator('main form input[name="q"]'); await q.fill('willow plates'); await q.press('Enter'); await settle(page, 900); const after = await text(page); check('13.1', `typing a search afterwards finds the items by words (${tag})`, /q=willow/.test(page.url()) && /Blue Willow Dinner Plates/.test(after), page.url().replace(L.BASE, '')); check('13.1', `a new search by words takes the photo and its results away (${tag})`, !/matching your photo|Results for your photo/.test(after), flat((after.match(/Results for your photo[\s\S]{0,160}/) || [''])[0])); await pix(page, `camera-then-text-${tag}`);
    await choose(page, PHOTO); await done(page); const again = page.locator('main form input[name="q"]'); await again.press('Enter'); await settle(page, 900); const same = await text(page); check('13.1', `pressing Search with the same words also takes the photo away (${tag})`, !/matching your photo|Results for your photo/.test(same) && /Blue Willow Dinner Plates/.test(same), flat((same.match(/Results for your photo[\s\S]{0,160}/) || [''])[0]));
    await ctx.close(); console.log('role', who);
  });

  for (const [view, theme] of CONFIGS) await step('13.2', `the visitors' limit (${view} ${theme})`, async () => {
    const tag = `${view}-${theme}`, ctx = await context(view, theme); const page = await open(ctx, '/search'); say({ labels: ['Lamp'] }); const n = asked().length; await choose(page, PHOTO); await done(page); const a = await alert(page);
    check('13.2', `a visitor over the day's limit is told to sign in or use words, and the service is not asked (${tag})`, /Photo search is used up for visitors today\. Sign in to keep using it, or search by keyword\./.test(a) && asked().length === n && (a.match(/used up/g) || []).length === 1, a); await shoot(page, `camera-limit-${tag}`, { full: false }); await readable(page, '13.2', `the limit message is readable (${tag})`, 'main form'); await ctx.close();
  });

  await step('13.3', 'a member goes on, by keyboard, and sees what their pass opens', async () => {
    const seen = {};
    for (const r of ['new', 'payer']) {
      const ctx = await context('desk', 'light', r); const page = await open(ctx, '/search'); say({ labels: ['Watch'] });
      await page.locator('main form input[name="q"]').focus(); await page.keyboard.press('Tab'); const at = await page.evaluate(() => document.activeElement.getAttribute('aria-label')); if (at === 'Search by photo') await choose(page, PHOTO, 'Enter'); else await choose(page, PHOTO); await done(page); seen[r] = { at, gold: (await text(page)).includes(GOLD) };
      if (r === 'payer') {
        await pix(page, 'camera-early-item-payer-desk-light'); const other = await open(ctx, '/faq');
        await other.locator('button[aria-label^="User menu"]:visible').first().click(); await other.waitForTimeout(500); await other.locator('button:visible').filter({ hasText: /^\s*(Logout|Log out|Sign out)\s*$/i }).first().click(); await other.waitForURL(/login/, { timeout: 15000 }); await page.waitForTimeout(2500);
        const t = await text(page); check('13.3', 'signing out in another tab takes the photo and its early item off this one', !t.includes(GOLD) && !/Results for your photo/.test(t) && !(await page.locator('img[alt="The photo you chose"]').count()), flat(t.slice(0, 250))); await pix(page, 'camera-after-other-tab-sign-out-desk-light');
      }
      await ctx.close();
    }
    check('13.3', 'the camera is the next stop after the field and Enter opens it; only the member with the pass sees the held item', seen.new.at === 'Search by photo' && seen.payer.at === 'Search by photo' && !seen.new.gold && seen.payer.gold, JSON.stringify(seen));
  });

  await step('13.4', 'photo search switched off for the month', async () => {
    // A second server whose spending limit is reached. The browser sends only the photo there.
    const root = process.env.QA_ROOT; const srv = spawn('npx', ['tsx', 'src/index.ts'], { cwd: path.join(root, 'packages/backend'), env: { ...process.env, PORT: '3003', NODE_ENV: 'development', AI_DAILY_CALL_CAP: '0', NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${root}/qa/outside.cjs`, GOOGLE_VISION_API_KEY: 'qa-no-key' }, stdio: 'ignore', detached: true });
    for (let i = 0; i < 60; i++) { if (await fetch('http://localhost:3003/api/sales?limit=1').then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 1500)); }
    for (const [view, theme] of [['desk', 'dark'], ['phone', 'light']]) {
      const tag = `${view}-${theme}`, ctx = await context(view, theme, 'new'); await ctx.route('**/api/search/visual', (r) => r.continue({ url: 'http://localhost:3003/api/search/visual' }));
      const page = await open(ctx, '/search'); await choose(page, PHOTO); await done(page); const a = await alert(page); check('13.4', `the message says to search with words (${tag})`, /Photo search isn't available right now\. Please search by keyword instead\./.test(a), a); await shoot(page, `camera-switched-off-${tag}`, { full: false }); await ctx.close();
    }
    try { process.kill(-srv.pid); } catch {}
  });
});
