// Opens every page of a list in all four width and theme combinations at once: does it load, is every text readable
// (WCAG AA, also on a gradient, by its worst colour), does it fit, is anything cut off or covered. Prints contact sheets.
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const L = require('./lib.cjs');
const { db, H, OUT, BASE, CONFIGS, context, open, check, step, text, pix, overflow } = L;
const sharp = createRequire(path.resolve('packages/backend/package.json'))('sharp');
const MAIN = 'cqamain000000000000000000';
const DIR = path.join(OUT, 'walk');
const slug = (u) => (u === '/' ? 'home' : u.replace(/^\//, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/0{6,}/, '').slice(0, 60));
const faint = (page) => page.evaluate(() => {
  const rgb = (c) => { const m = c.match(/[\d.]+/g); return m ? m.map(Number) : [0, 0, 0, 0]; };
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const mix = (over, under, a) => under.map((v, i) => v * (1 - a) + over[i] * a);
  const out = []; let n = 0, pictures = 0; const seen = new Set(); const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const s = walker.currentNode.textContent.trim(), el = walker.currentNode.parentElement;
    if (!s || !el || seen.has(el) || el.closest('script,style,noscript,svg,option,.leaflet-container') || /^[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u.test(s)) continue;
    seen.add(el); const cs = getComputedStyle(el), r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || cs.visibility === 'hidden' || el.closest('[disabled],[aria-disabled="true"],[aria-hidden="true"]') || cs.webkitTextFillColor === 'rgba(0, 0, 0, 0)') continue;
    let node = el, faded = 1, onPicture = false; const layers = [];
    while (node) { const c = getComputedStyle(node); faded *= Number(c.opacity); const img = c.backgroundImage;
      if (/url\(/.test(img)) { onPicture = true; break; }
      if (img !== 'none') { const stops = (img.match(/rgba?\([^)]*\)/g) || []).map(rgb); if (stops.length) { layers.push(stops); if (stops.every((x) => (x.length > 3 ? x[3] : 1) === 1)) break; } }
      const b = rgb(c.backgroundColor), a = b.length > 3 ? b[3] : 1; if (a > 0) layers.push([b]); if (a === 1) break;
      if (c.position === 'absolute' && node.parentElement?.querySelector(':scope > img, :scope > div > img')) { onPicture = true; break; } node = node.parentElement; }
    if (onPicture) { pictures++; continue; } if (faded < 0.1) continue; n++;
    let bgs = [[255, 255, 255]]; for (const stops of layers.reverse()) bgs = bgs.flatMap((bg) => stops.map((x) => mix(x, bg, x.length > 3 ? x[3] : 1))).slice(0, 27);
    const fg = rgb(cs.color), fa = (fg.length > 3 ? fg[3] : 1) * faded; const ratio = Math.min(...bgs.map((bg) => { const [x, y] = [lum(mix(fg, bg, fa)), lum(bg)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); }));
    const size = parseFloat(cs.fontSize), large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700), need = large ? 3 : 4.5;
    if (ratio < need - 0.05) out.push({ frame: !!el.closest('header, body > div > nav, footer') && !el.closest('main'), r: Math.round(ratio * 100) / 100, s: s.slice(0, 40), c: String(el.className).slice(0, 90) || el.tagName.toLowerCase(), st: (el.getAttribute('style') || '').slice(0, 60) });
  }
  return { out: out.sort((a, b) => a.r - b.r), n, pictures };
});
const cut = (page) => page.evaluate(() => {
  const clipped = []; for (const e of document.querySelectorAll('main *')) { if (![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue; const cs = getComputedStyle(e), bx = e.getBoundingClientRect(); if (!e.offsetParent || bx.width < 3 || bx.height < 3 || cs.webkitLineClamp !== 'none' || cs.textOverflow === 'ellipsis' || /sr-only/.test(e.className)) continue; if ((/hidden|clip/.test(cs.overflowX) && e.scrollWidth > e.clientWidth + 2) || (/hidden|clip/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 4)) clipped.push(`"${e.innerText.slice(0, 40)}"`); }
  const wide = [...document.querySelectorAll('main button, main a')].filter((e) => e.offsetParent && e.innerText?.trim() && !e.closest('[class*="overflow-x"],[class*="overflow-auto"],[style*="overflow"]')).filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.right > innerWidth + 1 || r.left < -1); }).map((e) => `"${e.innerText.trim().slice(0, 30)}" off the screen`);
  return [...clipped, ...wide].slice(0, 5);
});
async function sheets(name, list, views, cols) {
  for (const view of views) { const w = view === 'desk' ? 388 : 194, h = view === 'desk' ? 420 : 640, per = view === 'desk' ? 8 : 8, perRow = view === 'desk' ? 4 : 8; const cells = []; for (const u of list) for (const theme of ['light', 'dark']) { const f = path.join(DIR, `${slug(u)}-${view}-${theme}.jpg`); if (fs.existsSync(f)) cells.push([u, theme, f]); }
    for (let k = 0; k * per < cells.length; k++) { const part = cells.slice(k * per, (k + 1) * per), rows = Math.ceil(part.length / perRow); const items = await Promise.all(part.map(async ([u, theme, f], i) => { const label = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="18"><rect width="${w}" height="18" fill="#fde047"/><text x="3" y="13" font-size="${view === 'desk' ? 12 : 9}" font-family="DejaVu Sans, Arial">${`${u.replace(/0{8,}/, '~').replace(/&/g, '+')} ${theme}`.slice(0, view === 'desk' ? 56 : 36)}</text></svg>`); const cell = await sharp(await sharp(f).resize({ width: w }).toBuffer()).extract({ left: 0, top: 0, width: w, height: Math.min(h, (await sharp(await sharp(f).resize({ width: w }).toBuffer()).metadata()).height) }).toBuffer(); const left = (i % perRow) * (w + 4), top = Math.floor(i / perRow) * (h + 22); return [{ input: label, left, top }, { input: cell, left, top: top + 18 }]; }));
      fs.mkdirSync(path.join(OUT, 'pix'), { recursive: true }); await sharp({ create: { width: perRow * (w + 4), height: rows * (h + 22), channels: 3, background: '#888' } }).composite(items.flat()).jpeg({ quality: 62 }).toFile(path.join(OUT, 'pix', `sheet-${name}-${view}-${String(k + 1).padStart(2, '0')}.jpg`)); } }
}
/** `groups`: [role, [paths]]. A path may be ['/path', { to: /where it may lead/ }]. */
async function walk(name, groups) {
  fs.mkdirSync(DIR, { recursive: true }); const tally = new Map(); const all = [];
  const frame = new Map();
  for (const [role, pages] of groups) await Promise.all(CONFIGS.map(async ([view, theme]) => {
    // a sign-in of its own for each window size and theme, and a pass through the site's request limits: a person does not open 200 pages in ten minutes
    const ctx = role ? (await L.signIn(role, view, theme)).ctx : await context(view, theme); for (const p of ctx.pages()) await p.close(); let page = null; const tag = `${view} ${theme}`;
    for (const entry of pages) { const [u, o] = Array.isArray(entry) ? entry : [entry, {}]; if (view === 'desk' && theme === 'light') all.push(u);
      await step('W', `${u} (${role || 'signed out'}, ${tag})`, async () => {
        page = await open(ctx, u); await page.waitForTimeout(500); if (role && ((/\/login/.test(page.url()) && !/login/.test(u)) || /Something went wrong|couldn't load your purchase/i.test(await text(page)))) { console.log('again after a minute', u, tag); await page.waitForTimeout(61000); await open(ctx, u, { page }); } await page.waitForFunction(() => !document.querySelector('main .animate-pulse, main .animate-spin'), null, { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(300);
        const t = await text(page), at = page.url().replace(BASE, ''), inside = t.replace(/\s+/g, ' '); const f = await faint(page), wide = await overflow(page), c = await cut(page); const foots = await page.locator('footer').evaluateAll((a) => a.filter((e) => e.offsetParent && /FindA/.test(e.innerText)).length); const stay = at.split('?')[0] === u.split('?')[0] || (o.to && o.to.test(at));
        const broken = /Application error|Something went wrong|Page not found|500 - |Failed to load|Couldn't load/i.exec(inside); const err = broken && !o.may?.test(broken[0]);
        for (const x of f.out.filter((y) => y.frame)) { const key = `${theme} | ${x.r} "${x.s}" [${x.c}]`; frame.set(key, (frame.get(key) || 0) + 1); } f.out = f.out.filter((y) => !y.frame);
        console.log('FJ', JSON.stringify([u, role, view, theme, at, f.n, [...new Set(f.out.map((x) => `${x.r}|${x.c}|${x.s}`))]]));
        for (const x of f.out) { const key = `${theme} | ${x.c}${x.st ? ` {${x.st}}` : ''}`; const e = tally.get(key) || { r: x.r, s: x.s, where: new Set() }; e.r = Math.min(e.r, x.r); e.where.add(`${u} ${view}`); tally.set(key, e); }
        check('W', `${u} opens and fits (${role || 'signed out'}, ${tag})`, stay && !err && !wide && !c.length && foots < 2 && inside.length > 200, `${stay ? '' : `went to ${at} ; `}${err ? `says "${broken[0]}" ; ` : ''}${wide || ''}${c.length ? ` ; cut: ${c.join(', ')}` : ''}${foots > 1 ? ` ; ${foots} footers` : ''}`);
        check('C', `${u} is readable (${role || 'signed out'}, ${tag})`, !f.out.length, `${f.n} texts, ${f.pictures} on pictures${f.out.length ? ` ; too faint: ${f.out.slice(0, 6).map((x) => `${x.r} "${x.s}" [${x.c}]`).join(' | ')}` : ''}`);
        const fl = await L.fields(page, 'main'); if (fl.n) check('F', `${u}: what one types can be read (${role || 'signed out'}, ${tag})`, !fl.out.length, `${fl.n} fields${fl.out.length ? ` ; ${fl.out.slice(0, 5).map((x) => `${x.ratio} "${x.who}" [${x.cls}]`).join(' | ')}` : ''}`);
        await page.evaluate(() => window.scrollTo(0, 0)); const hgt = Math.min(1560, await page.evaluate(() => document.documentElement.scrollHeight)); const buf = await page.screenshot({ animations: 'disabled', scale: 'css', fullPage: true, clip: { x: 0, y: 0, width: page.viewportSize().width, height: Math.max(500, hgt) } }); await sharp(buf).jpeg({ quality: 75 }).toFile(path.join(DIR, `${slug(u)}-${view}-${theme}.jpg`));
        if (!stay || err || f.out.length || wide || c.length || fl.out.length) { const mark = f.out[0]; const el = mark && page.getByText(mark.s.slice(0, 30)).first(); await pix(page, `walk-${slug(u)}-${view}-${theme}`, mark && (await el.isVisible().catch(() => false)) ? el : ''); }
        await page.close(); }); if (page && !page.isClosed()) await page.close(); }
    await ctx.close(); }));
  for (const theme of ['light', 'dark']) { const rows = [...frame].filter(([k]) => k.startsWith(theme)); check('C', `the header, menu and footer are readable on every page (${theme})`, !rows.length, rows.map(([k, n]) => `${n}x ${k.slice(theme.length + 3)}`).slice(0, 8).join(' ; ')); }
  console.log('FAINT CLASSES'); for (const [k, e] of [...tally].sort((a, b) => b[1].where.size - a[1].where.size).slice(0, 90)) console.log(`  ${e.r} ${k} "${e.s}" <- ${e.where.size}: ${[...e.where].slice(0, 4).join(' ; ')}`);
  await sheets(name, all, ['desk', 'phone']);
}
/** Something on every page: messages, a hold, a purchase, a consignor and so on. What the database refuses is logged. */
async function furnish() {
  const make = async (what, f) => { try { await f(); } catch (e) { console.log('no', what, e.message.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 260)); } }; const later = new Date(Date.now() + 20 * H);
  await make('teams plan', () => db.organizer.update({ where: { id: 'qa-org-pro' }, data: { subscriptionTier: 'TEAMS', customStorefrontSlug: 'qa-olive-pro' } }));
  for (const u of ['pro', 'payer', 'admin']) await make('notification', () => db.notification.createMany({ data: [['sale_alert', 'New sale near you', 'Willow Farm Estate Sale opens tomorrow at 9:00 AM.', false], ['message', 'New message', 'Olive Pro Sales wrote to you.', true]].map(([type, title, body, read]) => ({ userId: `qa-${u}`, type, title, body, read })) }));
  await make('conversation', () => db.conversation.create({ data: { id: 'qa-conv', shopperUserId: 'qa-payer', organizerId: 'qa-org-pro', saleId: MAIN, messages: { create: [{ senderId: 'qa-payer', body: 'Is the brass lamp still there?' }, { senderId: 'qa-pro', body: 'Yes, come by at nine.' }] } } }));
  await make('hold', () => db.itemReservation.create({ data: { itemId: 'qa-lot-ok', userId: 'qa-payer', expiresAt: later, status: 'PENDING' } }));
  await make('purchase', () => db.purchase.create({ data: { id: 'qa-buy-1', userId: 'qa-payer', itemId: 'qa-lamp', saleId: MAIN, amount: 45, status: 'PAID', squarePaymentId: 'QaRealRef9' } }));
  await make('favorite', () => db.favorite.createMany({ data: ['qa-lamp', 'qa-rare', 'qa-lot-one'].map((itemId) => ({ userId: 'qa-payer', itemId })) }));
  await make('review', () => db.review.create({ data: { userId: 'qa-payer', saleId: MAIN, rating: 4, comment: 'Well organized, friendly people.' } }));
  await make('saved search', () => db.savedSearch.create({ data: { userId: 'qa-payer', name: 'Brass lamps', filters: { q: 'brass lamp' } } }));
  await make('consignor', () => db.consignor.create({ data: { id: 'qa-consignor', workspaceId: 'qa-ws', name: 'Connie Signor', email: 'connie@example.com', commissionRate: 60 } }));
  await make('coupon', () => db.coupon.create({ data: { code: 'QA5OFF', userId: 'qa-payer', discountType: 'FIXED', discountValue: 5, expiresAt: later } }));
  await make('bounty', () => db.missingListingBounty.create({ data: { userId: 'qa-payer', description: 'Looking for a green depression glass pitcher', saleId: MAIN } }));
  await make('appraisal', () => db.appraisalRequest.create({ data: { submittedByUserId: 'qa-pro', itemTitle: 'Walnut Mantel Clock', itemDescription: 'Runs, chimes on the hour.', itemCategory: 'Furniture', expiresAt: later } }));
  await make('haul', () => db.uGCPhoto.create({ data: { userId: 'qa-payer', photoUrl: 'https://res.cloudinary.com/demo/qa-item.jpg', caption: 'Saturday finds', status: 'APPROVED', isHaulPost: true } }));
  await make('trail', () => db.treasureTrail.create({ data: { id: 'qa-wtrail', userId: 'qa-pro', organizerId: 'qa-org-pro', name: 'River Walk Trail', description: 'Three stops along the river.', type: 'DISCOVERY', minStopsRequired: 3, isActive: true, isPublic: true, shareToken: 'qawtrail', stops: { create: [0, 1, 2].map((n) => ({ stopType: 'LANDMARK', stopName: ['Old Mill', 'Clock Tower', 'Boat House'][n], address: `${n + 1} River Walk`, latitude: 42.9634, longitude: -85.6681, baseXp: 3, order: n })) } } }));
  // the page of one organizer only takes ids that look like the real ones
  await make('organizer with a real-looking id', async () => { await db.user.create({ data: { id: 'qa-pageorg', email: 'qa-pageorg@example.com', name: 'Page Org', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] } }); await db.organizer.create({ data: { id: 'cqaorganizer000000000000', userId: 'qa-pageorg', businessName: 'Maple Street Estate Sales', timezone: 'America/Detroit', onboardingComplete: true, claimStatus: 'CLAIMED', address: '12 Maple Street, Grand Rapids, MI' } }); const m = await db.sale.findUnique({ where: { id: MAIN } }); const { id, createdAt, updatedAt, organizerId, ...rest } = m; await db.sale.create({ data: Object.fromEntries(Object.entries({ ...rest, id: 'cqapageorgsale0000000000', title: 'Maple Street Estate Sale', organizerId: 'cqaorganizer000000000000' }).filter(([, v]) => v !== null)) }); });
  await make('photo-less item', () => db.item.create({ data: { id: 'qa-nophoto', title: 'Pine Blanket Chest', description: 'Good condition.', saleId: MAIN, organizerId: 'qa-org-pro', price: 120, category: 'Furniture', condition: 'GOOD', rarity: 'RARE', photoUrls: [], draftStatus: 'PUBLISHED', embedding: [], createdAt: new Date(Date.now() - 48 * H) } }));
  await fetch(`${BASE}/api/revalidate?secret=${process.env.REVALIDATE_SECRET}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paths: ['/', `/sales/${MAIN}`, '/items/qa-lamp', '/categories/furniture', '/city/grand-rapids-mi', '/organizers/qa-org-pro', '/leaderboard'] }) }).catch(() => {});
}
module.exports = { walk, furnish, MAIN };
