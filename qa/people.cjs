// What the journeys late, payouts and haul share: receipts, return requests, the Payouts table and the dialogs, as a person uses them.
const fs = require('fs');
const path = require('path');
const L = require('./lib.cjs');
const W = require('./wizard.cjs');
const { OUT, open, settle } = L;
const jsonl = (file) => { try { return fs.readFileSync(path.join(OUT, file), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const mails = (to, re) => jsonl('mails.jsonl').filter((m) => [].concat(m.to).join().includes(to) && re.test(m.subject));
const flat = (s) => s.replace(/[\u00a0\u202f]/g, ' ').replace(/\s*\n+\s*/g, ' | ');
const MODAL = '[aria-labelledby="return-request-modal-title"]';
const RECEIPTS = '/shopper/history?view=receipts';
const card = (page, title) => page.locator('div.shadow-sm').filter({ hasText: title }).filter({ hasText: 'Receipt' }).last();
const ask = (page, title) => card(page, title).getByRole('button', { name: 'Request Return' });
const toasts = (page) => page.locator('div.fixed.right-4 > div').allInnerTexts().then((a) => a.map((x) => flat(x).replace(' | ×', '')));
async function watched(ctx, url) {
  const page = await ctx.newPage(); L.watch(page, ctx.tag); await W.listen(page); page.sent = [];
  page.on('response', (r) => { const q = r.request(); if (/\/api\/(returns|stripe\/refund\/|ugc-photos)/.test(r.url()) && q.method() !== 'GET') page.sent.push(`${q.method()} ${r.status()}`); });
  await open(ctx, url, { page }); return page;
}
/** Everything a cell of the row shows, piece by piece: is it whole, uncovered, inside the list, and clear of its neighbours? */
async function rowFaults(page, table, only) {
  return page.evaluate(([sel, only]) => {
    const t = document.querySelector(sel), box = t.closest('.overflow-x-auto') || t.parentElement, out = [], faults = [];
    const b = () => box.getBoundingClientRect();
    if (box.scrollWidth > box.clientWidth + 1) faults.push(`the list slides sideways by ${box.scrollWidth - box.clientWidth}px`);
    const shown = [...t.tBodies[0].rows].filter((r) => r.offsetParent && (!only || only.some((o) => r.innerText.includes(o))));
    const lines = (e) => { const g = document.createRange(); g.selectNodeContents(e); return [...g.getClientRects()].filter((r) => r.width > 1 && r.height > 1); };
    for (const row of shown) {
      row.scrollIntoView({ block: 'center' });
      const cells = [...row.cells].filter((c) => getComputedStyle(c).display !== 'none'), name = row.cells[0].innerText.slice(0, 24), rects = cells.map(lines);
      cells.forEach((c, i) => {
        const cs = getComputedStyle(c), say = (w) => faults.push(`${name}… "${c.innerText.slice(0, 20)}": ${w}`);
        for (const e of [c, ...c.querySelectorAll('*')]) { const s = getComputedStyle(e); if (s.textOverflow === 'ellipsis' || (/hidden|clip/.test(s.overflowX) && e.scrollWidth > e.clientWidth + 1)) say('shortened'); }
        if (cs.display !== 'table-cell' && c.scrollWidth > c.clientWidth + 1) say(`${c.scrollWidth - c.clientWidth}px wider than its place`);
        for (const r of rects[i]) {
          if (r.left < Math.max(0, b().left) - 1 || r.right > Math.min(innerWidth, b().right) + 1) say(`leaves the list (${Math.round(r.left)} to ${Math.round(r.right)}, list ${Math.round(b().left)} to ${Math.round(b().right)})`);
          for (const x of [r.left + 2, r.left + r.width / 2, r.right - 2]) { const y = r.top + r.height / 2; if (y < 0 || y > innerHeight) continue; const hit = document.elementFromPoint(x, y); if (hit && !c.contains(hit)) say(`under ${hit.tagName}.${String(hit.className).slice(0, 40)} at ${Math.round(x)}`); }
          rects.forEach((o, j) => { if (j > i) for (const q of o) { const w = Math.min(r.right, q.right) - Math.max(r.left, q.left), h = Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top); if (w > 1 && h > 2) say(`overlaps "${cells[j].innerText.slice(0, 20)}" by ${Math.round(w)}x${Math.round(h)}px`); } });
        }
      });
      const btn = row.querySelector('button'), k = btn?.getBoundingClientRect();
      out.push({ name: row.cells[0].innerText, texts: cells.map((c) => c.innerText.trim()), button: k ? [Math.round(k.width * 10) / 10, Math.round(k.height * 10) / 10] : null, blocks: getComputedStyle(row).display === 'grid', labels: cells.map((c) => getComputedStyle(c, '::before')).filter((s) => s.display !== 'none' && s.content !== 'none' && s.content !== 'normal').map((s) => `${s.content} ${s.color}`) });
    }
    return { rows: out, faults: [...new Set(faults)] };
  }, [table, only]);
}
/** The words of the refund dialog at 4.5:1. Its × is from before this change and is only noted. */
async function dialogReads(page, id, what, named) {
  const all = (await L.contrast(page, 'div.fixed.inset-0.z-50')).filter((c) => !c.off), words = all.filter((c) => c.s !== '×'), faint = words.filter((c) => c.ratio < c.need - 0.05), x = all.find((c) => c.s === '×');
  L.check(id, what, words.length > 3 && !faint.length && named.every((n) => words.some((c) => n.test(c.s))), `${words.length} texts, lowest ${words[0]?.ratio}:1 "${words[0]?.s}" ; ${faint.map((c) => `${c.ratio} "${c.s}"`).join(' | ') || 'none faint'} ; × ${x?.ratio}:1`);
}
module.exports = { jsonl, mails, flat, MODAL, RECEIPTS, card, ask, toasts, watched, rowFaults, dialogReads };
