// Shared helpers for the journeys: browser contexts per role/width/theme, results, screenshots, page health.
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const fromBackend = createRequire(path.resolve('packages/backend/package.json'));
const { chromium } = fromBackend('playwright');
const { PrismaClient } = fromBackend('@prisma/client');
const db = new PrismaClient();
const BASE = 'http://localhost:3000';
const OUT = process.env.QA_OUT;
const H = 3600000;
const PASSWORD = 'Qa-Release-Check-1';
const VIEWS = { desk: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const CONFIGS = [['desk', 'light'], ['desk', 'dark'], ['phone', 'light'], ['phone', 'dark']];
const results = [];
const health = [];
const outside = {};
let browser, lastPage;
const PIXDIR = path.join(process.env.QA_OUT || '/tmp', 'pix');
const PIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'pix.json'), 'utf8')); // screenshot name -> what to scroll to ('' = as it is)
// These journeys print every screenshot in the log; the others only the ones named in pix.json.
const ALL_PIX = ['dates', 'photos', 'storefront', 'ordinary', 'release', 'camera', 'limits', 'linedel', 'proof', 'refunds', 'last', 'pr135'].includes(process.env.QA_JOURNEY);
const PIC = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#b9a68a"/><circle cx="200" cy="150" r="70" fill="#7d6a4f"/></svg>';

const save = () => fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ results, health, outside }, null, 1));
const check = (id, what, ok, detail = '', shot = '') => {
  results.push({ id, what, ok: ok === null ? 'INFO' : ok ? 'PASS' : 'FAIL', detail: String(detail).slice(0, 900), shot });
  console.log(`${ok === null ? 'INFO' : ok ? 'PASS' : 'FAIL'} ${id} ${what} :: ${String(detail).slice(0, 400).replace(/\n/g, ' | ')}`);
  save();
};
/** Runs a step; a thrown error is a recorded failure of the step, never the end of the journey. */
const step = async (id, what, fn) => {
  try { await fn(); } catch (e) { if (lastPage && !lastPage.isClosed()) { console.log('AT FAILURE', lastPage.url(), (await text(lastPage).catch(() => '')).slice(0, 1200).replace(/\n+/g, ' | ')); await pix(lastPage, `fault-${id}-${results.length}`); } check(id, `${what} (step did not finish)`, false, e.message.split('\n').slice(0, 40).join(' ')); }
};

const states = {};
let people = 0;
async function context(view, theme, role, opts = {}) {
  browser = browser || (await chromium.launch());
  const ctx = await browser.newContext({
    viewport: VIEWS[view], isMobile: view === 'phone', hasTouch: view === 'phone', colorScheme: theme, serviceWorkers: 'block',
    locale: 'en-US', timezoneId: 'America/Detroit', storageState: role ? states[role] : undefined, ...opts,
  });
  people += 1;
  const address = `198.51.100.${people % 250}`;
  await ctx.addInitScript((th) => {
    try {
      localStorage.setItem('findasale_theme', th);
      for (const [k, v] of [['cookieConsent', 'declined'], ['findasale_onboarded', '1'], ['onboardingModalDismissed', 'true'], ['onboarding_dismissed_at', new Date().toISOString()], ['onboarding_wizard_seen', 'true'], ['explorer_guild_onboarded', 'true'], ['finda_welcome_dismissed', 'true'], ['addItemsWalkthroughSeen', '1'], ['city-heat-dismissed', 'true']]) localStorage.setItem(k, v);
    } catch {}
  }, theme);
  // Nothing but this machine is ever asked. Outside pictures become a drawn one.
  await ctx.route('**/*', (route) => {
    const url = new URL(route.request().url());
    const local = url.hostname === 'localhost';
    // Every browser is a different person at a different address, as on the real site.
    if (local && !url.pathname.startsWith('/_next/image')) return route.continue(url.port === '3000' ? { headers: { ...route.request().headers(), 'x-forwarded-for': address, ...(process.env.QA_RATE_LIMIT_BYPASS_SECRET ? { 'x-qa-bypass': process.env.QA_RATE_LIMIT_BYPASS_SECRET } : {}) } } : undefined);
    // The faked photo host: the very file that went through the real upload route, or a seeded one.
    const asked = url.pathname.startsWith('/_next/image') ? url.searchParams.get('url') || '' : route.request().url();
    const stored = asked.startsWith('https://res.cloudinary.com/qa/') && path.join(OUT, 'uploads', path.basename(new URL(asked).pathname));
    if (stored && fs.existsSync(stored)) return route.fulfill({ contentType: 'image/jpeg', body: fs.readFileSync(stored) });
    if (!local) outside[url.origin + url.pathname.slice(0, 60)] = (outside[url.origin + url.pathname.slice(0, 60)] || 0) + 1;
    if (route.request().resourceType() === 'image') return route.fulfill({ contentType: 'image/svg+xml', body: PIC });
    return route.abort();
  });
  ctx.on('page', (p) => { lastPage = p; });
  ctx.tag = `${view}-${theme}${role ? '-' + role : ''}`;
  return ctx;
}
function watch(page, tag) {
  const note = (kind, text) => health.push({ tag, kind, url: page.url().replace(BASE, ''), text: String(text).slice(0, 400) });
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (/ERR_FAILED|ERR_BLOCKED|Content Security Policy/.test(text) && !/localhost/.test(m.location()?.url || '')) return;
    if (/status of 4\d\d/.test(text) || /_vercel/.test(text + (m.location()?.url || ''))) return; // recorded as 4xx, or a hosting script that only exists on the host
    note('console', `${text} @ ${(m.location()?.url || '').replace(BASE, '').slice(0, 120)}`);
  });
  page.on('pageerror', (e) => note('pageerror', e.message));
  page.on('response', (r) => { if (r.status() >= 500 && r.url().startsWith(BASE)) note('5xx', `${r.status()} ${r.request().method()} ${r.url().replace(BASE, '')}`); else if (r.status() >= 400 && r.url().startsWith(BASE + '/api/')) r.text().catch(() => '').then((b) => note('4xx', `${r.status()} ${r.request().method()} ${r.url().replace(BASE, '')} ${b.slice(0, 120)}`)); });
}
async function open(ctx, url, opts = {}) {
  const page = opts.page || (await ctx.newPage());
  if (!opts.page) watch(page, ctx.tag);
  await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await settle(page);
  const junk = (await text(page).catch(() => '')).match(/[^\n]*(Invalid Date|\bNaN\b|\bundefined\b|\[object Object\])[^\n]*/);
  if (junk) health.push({ tag: ctx.tag, kind: 'junk', url, text: junk[0].trim().slice(0, 120) });
  return page;
}
async function settle(page, ms = 700) {
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
  await page.waitForTimeout(ms);
}
/** Text of the page body as a person reads it. */
const text = async (page) =>
  (await page.evaluate(() => {
    const all = document.body.innerText;
    const drawer = document.querySelector('#mobile-drawer'); // off screen until opened
    return drawer && drawer.getBoundingClientRect().left >= innerWidth - 2 ? all.replace(drawer.innerText, '') : all;
  })).replace(/\u00a0/g, ' ');
/** Sideways scroll and the elements that cause it. */
async function overflow(page) {
  return page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const over = document.documentElement.scrollWidth - w;
    if (over <= 1) return null;
    const who = [...document.querySelectorAll('body *')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && r.right > w + 1; }).slice(-3)
      .map((e) => `${e.tagName}.${String(e.className).slice(0, 80)} right=${Math.round(e.getBoundingClientRect().right)}`);
    return `${over}px wider than the screen: ${who.join(' ; ')}`;
  });
}
/** Text whose contrast against its nearest painted background is under 3:1. */
async function lowContrast(page) {
  return page.evaluate(() => {
    const rgb = (c) => { const m = c.match(/[\d.]+/g); return m ? m.map(Number) : [0, 0, 0, 0]; };
    const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    while (walker.nextNode()) {
      const s = walker.currentNode.textContent.trim();
      const el = walker.currentNode.parentElement;
      if (s.length < 2 || !el || seen.has(el)) continue;
      seen.add(el);
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || cs.visibility === 'hidden' || cs.opacity === '0' || /script|style/i.test(el.tagName)) continue;
      const fg = rgb(cs.color);
      const layers = [];
      let node = el, gradient = false, faded = 1;
      while (node) {
        const c = getComputedStyle(node);
        faded *= Number(c.opacity);
        if (c.backgroundImage !== 'none') { gradient = true; break; }
        const b = rgb(c.backgroundColor);
        const a = b.length > 3 ? b[3] : 1;
        if (a > 0) layers.push([b, a]);
        if (a === 1) break;
        node = node.parentElement;
      }
      if (gradient || el.closest('[disabled],[aria-disabled="true"]') || faded < 0.6) continue;
      let bg = [255, 255, 255];
      for (const [b, a] of layers.reverse()) bg = bg.map((v, i) => v * (1 - a) + b[i] * a);
      const fa = fg.length > 3 ? fg[3] : 1;
      const f = bg.map((v, i) => v * (1 - fa) + fg[i] * fa);
      const [x, y] = [lum(f), lum(bg)].sort((p, q) => q - p);
      const ratio = (x + 0.05) / (y + 0.05);
      if (ratio < 3) out.push(`${ratio.toFixed(2)} "${s.slice(0, 50)}" ${String(el.className).slice(0, 80)}`);
    }
    return out.slice(0, 12);
  });
}
/** Buttons and links a finger or mouse cannot reach because something else lies on top, and text cut off without an ellipsis. */
async function layout(page) {
  return page.evaluate(() => {
    const y0 = window.scrollY, covered = [], clipped = [];
    // With a pop-up open only its own buttons have to be reachable.
    const open = [...document.querySelectorAll('[role="dialog"]:not(#mobile-drawer), div.fixed.inset-0.z-50')].filter((d) => d.offsetWidth && d.querySelector('button')).pop();
    for (const e of [...(open || document).querySelectorAll(open ? 'button, a[href]' : 'main button, main a[href]')].slice(0, 90)) {
      const cs = getComputedStyle(e);
      if (!e.offsetParent || cs.visibility === 'hidden' || !e.innerText?.trim()) continue;
      e.scrollIntoView({ block: 'center' });
      const r = e.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.left >= innerWidth || r.right <= 0) continue;
      const hit = document.elementFromPoint(Math.min(innerWidth - 2, Math.max(1, r.left + r.width / 2)), Math.min(innerHeight - 2, Math.max(1, r.top + r.height / 2)));
      if (hit && hit !== e && !e.contains(hit) && !hit.contains(e) && !hit.closest('.z-\\[70\\], [aria-labelledby="user-menu"]')) covered.push(`"${e.innerText.trim().slice(0, 40)}" under ${hit.tagName}.${String(hit.className).slice(0, 60)}`);
    }
    window.scrollTo(0, y0);
    for (const e of document.querySelectorAll('main *, [role="dialog"] *')) {
      if (!e.childNodes.length || ![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
      const cs = getComputedStyle(e);
      if (!e.offsetParent || e.closest('#mobile-drawer') || cs.webkitLineClamp !== 'none' || cs.textOverflow === 'ellipsis' || /sr-only/.test(e.className)) continue;
      if ((/hidden|clip/.test(cs.overflowX) && e.scrollWidth > e.clientWidth + 2) || (/hidden|clip/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 4)) clipped.push(`"${e.innerText.slice(0, 50)}" ${String(e.className).slice(0, 60)}`);
      const r = e.getBoundingClientRect();
      let box = e.parentElement;
      while (box && box !== document.body && !/hidden|clip/.test(getComputedStyle(box).overflowX)) box = box.parentElement;
      if (box && box !== document.body && r.width) { const b = box.getBoundingClientRect(); if (r.right > b.right + 3 && b.width > 20 && !/auto|scroll/.test(getComputedStyle(box).overflowX)) clipped.push(`"${e.innerText.slice(0, 50)}" cut ${Math.round(r.right - b.right)}px by ${String(box.className).slice(0, 60)}`); }
    }
    return { covered: covered.slice(0, 8), clipped: clipped.slice(0, 8) };
  });
}
/** A small JPEG of the visible part of the page, for the pictures that are printed in the job log. */
async function pix(page, name, at) {
  try {
    if (at) { const el = typeof at === 'string' ? page.locator(at).first() : at; await el.evaluate((e) => e.scrollIntoView({ block: 'center' })).catch(() => {}); await page.waitForTimeout(250); }
    fs.mkdirSync(PIXDIR, { recursive: true });
    const buf = await page.screenshot({ animations: 'disabled', scale: 'css' });
    const w = page.viewportSize().width;
    await fromBackend('sharp')(buf).resize({ width: w > 900 ? 900 : w }).jpeg({ quality: w > 900 ? 52 : 45 }).toFile(path.join(PIXDIR, `${name}.jpg`));
  } catch (e) { console.log('pix failed', name, e.message.split('\n')[0]); }
}
/** Every text under `root` with its contrast ratio, worst first. Small text needs 4.5, large text 3. */
async function contrast(page, root = 'body') {
  return page.evaluate((root) => {
    const rgb = (c) => { const m = c.match(/[\d.]+/g); return m ? m.map(Number) : [0, 0, 0, 0]; };
    const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const out = [];
    for (const top of document.querySelectorAll(root)) {
      const walker = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
      const seen = new Set();
      while (walker.nextNode()) {
        const s = walker.currentNode.textContent.trim(), el = walker.currentNode.parentElement;
        if (!s || !el || seen.has(el) || /script|style/i.test(el.tagName) || /^[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u.test(s)) continue; // an emoji brings its own colours
        seen.add(el);
        const cs = getComputedStyle(el), r = el.getBoundingClientRect();
        if (!r.width || !r.height || cs.visibility === 'hidden') continue;
        const layers = []; let node = el, gradient = false, faded = 1;
        while (node) {
          const c = getComputedStyle(node); faded *= Number(c.opacity);
          if (c.backgroundImage !== 'none') { gradient = true; break; }
          const b = rgb(c.backgroundColor), a = b.length > 3 ? b[3] : 1;
          if (a > 0) layers.push([b, a]);
          if (a === 1) break;
          node = node.parentElement;
        }
        if (gradient) continue;
        let bg = [255, 255, 255];
        for (const [b, a] of layers.reverse()) bg = bg.map((v, i) => v * (1 - a) + b[i] * a);
        const fg = rgb(cs.color), fa = (fg.length > 3 ? fg[3] : 1) * faded, f = bg.map((v, i) => v * (1 - fa) + fg[i] * fa);
        const [x, y] = [lum(f), lum(bg)].sort((p, q) => q - p), ratio = (x + 0.05) / (y + 0.05);
        const size = parseFloat(cs.fontSize), large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
        const off = !!el.closest('[disabled],[aria-disabled="true"]');
        out.push({ s: s.slice(0, 60), ratio: Math.round(ratio * 100) / 100, need: large ? 3 : 4.5, off, cls: String(el.className).slice(0, 90) });
      }
    }
    return out.sort((a, b) => a.ratio - b.ratio);
  }, root);
}
/** What somebody types or picks: the colour of every field's own text against what is painted behind it, below 4.5 only. */
async function fields(page, root = 'body') {
  return page.evaluate((root) => {
    const rgb = (c) => (c.match(/[\d.]+/g) || [0, 0, 0, 0]).map(Number); const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const out = []; let n = 0;
    for (const e of document.querySelectorAll(`${root} input, ${root} textarea, ${root} select`)) {
      if (/checkbox|radio|range|file|hidden|submit|button|color/.test(e.type) || e.disabled) continue; const r = e.getBoundingClientRect(); if (!e.offsetParent && getComputedStyle(e).position !== 'fixed') continue; if (r.width < 10 || r.height < 10) continue; n++;
      const layers = []; for (let x = e; x; x = x.parentElement) { const c = getComputedStyle(x); if (c.backgroundImage !== 'none' && /gradient/.test(c.backgroundImage)) { const g = (c.backgroundImage.match(/rgba?\([^)]*\)/g) || []).map(rgb)[0]; if (g) { layers.push(g); if ((g[3] ?? 1) === 1) break; } } const b = rgb(c.backgroundColor), a = b.length > 3 ? b[3] : 1; if (a > 0) layers.push(b); if (a === 1) break; }
      let bg = [255, 255, 255]; for (const b of layers.reverse()) { const a = b.length > 3 ? b[3] : 1; bg = bg.map((v, i) => v * (1 - a) + b[i] * a); }
      const c = rgb(getComputedStyle(e).color), a = c.length > 3 ? c[3] : 1, fg = bg.map((v, i) => v * (1 - a) + c[i] * a); const [x, y] = [lum(fg), lum(bg)].sort((p, q) => q - p), ratio = Math.round((x + 0.05) / (y + 0.05) * 100) / 100;
      if (ratio < 4.45) out.push({ ratio, who: (e.getAttribute('aria-label') || e.placeholder || e.name || e.id || e.tagName).slice(0, 40), cls: String(e.className).slice(0, 90) });
    }
    return { n, out: out.sort((a, b) => a.ratio - b.ratio) };
  }, root);
}
/** Records which texts under `root` are too faint, and how the named ones do. */
async function readable(page, id, what, root, named = []) {
  const all = (await contrast(page, root)).filter((c) => !c.off);
  const faint = all.filter((c) => c.ratio < c.need - 0.05);
  if (faint.length) console.log('FAINT', what, faint.map((c) => `${c.ratio} "${c.s}" [${c.cls}]`).join(' | ').slice(0, 6000));
  const seen = named.map((n) => { const hit = all.filter((c) => n.test(c.s)); return `${n.source}: ${hit.length ? Math.min(...hit.map((c) => c.ratio)) : 'not found'}`; });
  const missing = named.filter((n) => !all.some((c) => n.test(c.s)));
  check(id, what, all.length > 0 && !faint.length && !missing.length, `${all.length} texts ; ${seen.join(' ; ')}${faint.length ? ' ; too faint: ' + faint.slice(0, 14).map((c) => `${c.ratio} "${c.s}" [${c.cls}]`).join(' | ') : ''}`);
  return faint;
}
/** Screenshot plus the page-health checks every screen gets. */
async function shoot(page, name, { full = true, health: h = true, at = '' } = {}) {
  const file = `${name}.png`;
  if (name in PIX || ALL_PIX) await pix(page, name, at || PIX[name] || '');
  await page.screenshot({ path: path.join(OUT, 'shots', file), fullPage: full, animations: 'disabled' }).catch((e) => console.log('shot failed', name, e.message.split('\n')[0]));
  if (h) {
    const wide = await overflow(page).catch(() => null);
    if (wide) health.push({ tag: name, kind: 'overflow', url: page.url().replace(BASE, ''), text: wide });
    for (const c of await lowContrast(page).catch(() => [])) health.push({ tag: name, kind: 'contrast', url: page.url().replace(BASE, ''), text: c });
    const lay = await layout(page).catch(() => ({ covered: [], clipped: [] }));
    for (const kind of ['covered', 'clipped']) for (const c of lay[kind]) health.push({ tag: name, kind, url: page.url().replace(BASE, ''), text: c });
  }
  save();
  return file;
}
/** Signs in through the login form with real typing and clicks and keeps the session for later contexts. */
async function signIn(role, view = 'desk', theme = 'light') {
  const ctx = await context(view, theme);
  const page = await open(ctx, '/login');
  await page.locator('input[type="email"]').first().fill(`qa-${role}@example.com`);
  await page.locator('input[type="password"]').first().fill(PASSWORD);
  await page.locator('form button[type="submit"]').first().click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 30000 });
  await settle(page);
  states[role] = await ctx.storageState();
  return { ctx, page };
}
/** A request from inside the page: same cookies, CSRF header and origin as the app's own calls. */
const call = (page, method, url, body) =>
  page.evaluate(async ([method, url, body]) => {
    const token = document.cookie.split('; ').find((r) => r.startsWith('csrf-token='))?.split('=')[1] || '';
    const r = await fetch('/api' + url, { method, headers: { 'Content-Type': 'application/json', 'x-csrf-token': token }, body: body ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await r.json(); } catch {}
    return { status: r.status, data };
  }, [method, url, body]);
/** The open pop-up. ConfirmDialog has no dialog role, so it is found by its backdrop. */
const popup = (page) => page.locator('[role="dialog"]:not(#mobile-drawer):visible, div.fixed.inset-0.z-50:has(> div > h2):visible').last();
const tally = (rows) => { const m = new Map(); for (const [k, v] of rows) { const e = m.get(k) || { n: 0, where: new Set() }; e.n++; if (e.where.size < 5) e.where.add(v); m.set(k, e); } return [...m].sort((a, b) => b[1].n - a[1].n); };
// 5xx answers that are right here: services the test copy has no key for. A journey adds the ones it fakes on purpose.
const expected = [/^503 GET \/api\/etsy\/connection/];
const finish = async () => {
  const bad5 = health.filter((h) => h.kind === '5xx' && !expected.some((r) => r.test(h.text)));
  check('health', 'no 5xx answer that was not faked on purpose', !bad5.length, [...new Set(bad5.map((h) => `${h.text} <- ${h.tag} ${h.url}`))].join(' ; '));
  const thrown = health.filter((h) => h.kind === 'pageerror');
  check('health', 'no uncaught error in the browser', !thrown.length, [...new Set(thrown.map((h) => `${h.text} <- ${h.tag} ${h.url}`))].join(' ; '));
  const junk = health.filter((h) => h.kind === 'junk');
  check('health', 'no "Invalid Date", "NaN" or "undefined" on any page', !junk.length, [...new Set(junk.map((h) => `"${h.text}" <- ${h.tag} ${h.url}`))].join(' ; '));
  save();
  await browser?.close();
  await db.$disconnect();
  const bad = results.filter((r) => r.ok === 'FAIL').length;
  const noise = /_vercel\/|speed-insights|insights\/script|ERR_FAILED/;
  for (const kind of ['pageerror', '5xx', '4xx', 'console', 'overflow', 'covered', 'clipped', 'contrast']) {
    const rows = health.filter((h) => h.kind === kind && !noise.test(h.text));
    console.log(`HEALTH ${kind}: ${rows.length}`);
    for (const [k, e] of tally(rows.map((h) => [h.text.slice(0, 260), `${h.tag} ${h.url}`.slice(0, 90)])).slice(0, 45)) console.log(`  ${e.n}x ${k.replace(/\n/g, ' ')} <- ${[...e.where].join(' ; ')}`);
  }
  console.log(`${results.length} checks, ${bad} failed, ${health.length} page-health notes`);
  process.exitCode = bad ? 1 : 0;
};
const main = (fn) => fn().catch((e) => { check('journey', 'journey crashed', false, e.stack); }).then(finish);
const backendLog = () => { try { return fs.readFileSync(path.join(OUT, 'backend.log'), 'utf8'); } catch { return ''; } };
module.exports = { expected, PASSWORD, db, H, BASE, OUT, CONFIGS, VIEWS, check, step, context, open, settle, text, shoot, signIn, call, main, states, backendLog, overflow, popup, pix, readable, contrast, fields };
