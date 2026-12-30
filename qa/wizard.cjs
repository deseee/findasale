// Clicks through create-sale and edit-sale as an organizer does.
const path = require('path');
const L = require('./lib.cjs');
const { BASE, OUT, open, settle, text, db } = L;
const ZONE = 'America/Detroit';
const day = (n) => new Date(Date.now() + n * 24 * L.H).toLocaleDateString('en-CA', { timeZone: ZONE });
/** The instant of a clock time in Detroit. All days used here are before the clocks change in March (UTC-5). */
const iso = (date, clock) => new Date(`${date}T${clock}:00-05:00`).toISOString();
const long = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
const photo = (n) => path.join(OUT, `photo-${n}.jpg`);
const heading = (page) => page.locator('main h1').first().innerText();
const footer = (page, name) => page.locator('div.sticky').getByRole('button', { name }).first();
const next = async (page) => { await footer(page, /Continue|Skip photos/).click(); await page.waitForTimeout(500); };
const nameBox = (page) => page.locator('input[aria-describedby*="sale-name-helper"]');
/** The messages that pop up are gone after some seconds, so they are collected as they appear. */
const listen = (page) => page.addInitScript(() => {
  window.__said = [];
  const note = (n) => { const e = n.nodeType === 1 ? n : n.parentElement; const t = e?.innerText?.trim(); if (t && t.length < 400) window.__said.push(t); };
  new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach(note))).observe(document, { childList: true, subtree: true });
});
const said = (page) => page.evaluate(() => window.__said.join(' || '));

async function stepOne(page, { type, title, description }) {
  await page.locator(`#sale-type-${type}`).click();
  await nameBox(page).fill(title);
  if (description) {
    const more = page.getByRole('button', { name: /Add a description for shoppers/ });
    if (await more.count()) await more.click();
    await page.getByPlaceholder(/Tell shoppers what to expect/).fill(description);
  }
}
async function place(page, { address = '412 Quince Hollow Rd', city = 'Paw Paw', state = 'MI', zip = '49079' } = {}) {
  await page.locator('#address').fill(address);
  await page.keyboard.press('Escape'); await page.keyboard.press('Tab');
  await page.getByLabel('City', { exact: true }).fill(city);
  await page.getByLabel('State', { exact: true }).fill(state);
  await page.getByLabel('ZIP', { exact: true }).fill(zip);
}
async function dates(page, { start, end, opens, closes }) {
  await page.getByLabel('Start date').fill(start);
  await page.getByLabel('End date').fill(end);
  if (opens) { await page.getByLabel('Open', { exact: true }).fill(opens); await page.getByLabel('Close', { exact: true }).fill(closes); }
  await page.keyboard.press('Tab');
}
async function addPhotos(page, files, wait = 400) {
  const had = await shownPhotos(page);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: /Take \/ Upload Photo/ }).click()]);
  await chooser.setFiles(files);
  await page.waitForFunction((n) => document.querySelectorAll('main img[alt^="Photo "]').length >= n, had.length + files.length, { timeout: 25000 }).catch(() => {});
  if (wait) await page.waitForTimeout(wait);
  return shownPhotos(page);
}
const shownPhotos = (page) => page.locator('main img[alt^="Photo "]').evaluateAll((i) => i.map((x) => x.getAttribute('src').split('/').pop()));
async function publish(page) {
  await page.getByRole('button', { name: /^Publish now/ }).first().click();
  await page.getByRole('button', { name: 'Publish, then add items' }).click();
}
/** Waits for the "is live" screen, or the pop-up of a first sale, and tells the sale's address. */
async function live(page) {
  await page.waitForFunction(() => /is live\.|Your first sale is on PRO/.test(document.body.innerText), null, { timeout: 25000 });
  await page.waitForTimeout(400);
}
/** What the "When" box of a public sale page says. */
const when = (page) => page.evaluate(() => {
  const head = [...document.querySelectorAll('div')].find((d) => d.children.length === 0 && d.textContent.trim() === 'When' && d.offsetParent);
  return head ? head.parentElement.innerText.replace(/[\u202f\u00a0]/g, ' ').replace(/\s*\n+\s*/g, ' | ') : 'no When box';
});
/** Opens a sale as a visitor. After an edit the page is rebuilt about a minute later, so `until` may need some reloads. */
async function visit(ctx, id, until = () => true, wait = 100000) {
  const page = await ctx.newPage();
  const t0 = Date.now();
  for (;;) {
    const r = await page.goto(`${BASE}/sales/${id}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await settle(page);
    const ok = await Promise.resolve().then(() => until(page, r)).catch(() => false);
    if (ok || Date.now() - t0 > wait) return { page, status: r.status(), ok, seconds: Math.round((Date.now() - t0) / 1000) };
    await page.waitForTimeout(6000);
  }
}
/** Edit-sale, ready to type in. */
async function edit(ctx, id, page) {
  const p = await open(ctx, `/organizer/edit-sale/${id}`, page ? { page } : {});
  await p.locator('#edit-title').waitFor({ timeout: 25000 });
  await settle(p, 900);
  return p;
}
/** Presses Save Changes. A save that worked goes on to the dashboard. */
async function save(page) {
  await page.getByRole('button', { name: 'Save Changes' }).first().click();
  return page.waitForURL(/\/organizer\/dashboard/, { timeout: 20000 }).then(() => true, () => false);
}
const stored = async (id) => {
  const s = await db.sale.findUnique({ where: { id }, include: { saleDays: { orderBy: { startsAt: 'asc' } } } });
  return { title: s.title, start: s.startDate.toISOString(), end: s.endDate.toISOString(), days: s.saleDays.map((d) => `${d.startsAt.toISOString()}/${d.endsAt.toISOString()}`), photos: s.photoUrls.map((u) => u.split('/').pop()), status: s.status, type: s.saleType, ongoing: s.isOngoing };
};
const mine = (role, title) => db.sale.findMany({ where: { organizer: { userId: `qa-${role}` }, ...(title ? { title } : {}) }, orderBy: { createdAt: 'asc' } });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
module.exports = { day, iso, long, photo, heading, footer, next, nameBox, listen, said, stepOne, place, dates, addPhotos, shownPhotos, publish, live, when, visit, edit, save, stored, mine, same };
