/**
 * Text that was too light to read (2026-12-30): the toasts of the whole site (white on light green was 2.28:1), and what the
 * sale page and the settings say about returns. All at least 4.5:1, with the colors of tailwind.config.js.
 * Run: tsx --test lib/__tests__/readableText.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const colors = require('tailwindcss/resolveConfig')(require('../../tailwind.config.js')).theme.colors;
const read = (file: string) => readFileSync(path.join(__dirname, '../..', file), 'utf8');

type RGB = number[];
const hex = (color: string): RGB => [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
const named = (name: string) => { const [, family, shade] = /^(\w+)-(\d+)$/.exec(name)!; return hex(colors[family][shade]); };
const over = (top: RGB, alpha: number, below: RGB) => top.map((c, i) => c * alpha + below[i] * (1 - alpha));
const light = (color: RGB) => {
  const [r, g, b] = color.map((c) => c / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
function readable(text: RGB, behind: RGB, what: string) {
  const [a, b] = [light(text), light(behind)].sort((x, y) => y - x);
  assert.ok((a + 0.05) / (b + 0.05) >= 4.5, `${what}: ${((a + 0.05) / (b + 0.05)).toFixed(2)}`);
}
const [WHITE, BLACK] = [[255, 255, 255], [0, 0, 0]];

test('every toast, in both modes', () => {
  const toasts = Array.from(read('components/ToastContext.tsx').matchAll(/(\w+): 'bg-(\S+) text-white dark:bg-(\S+)'/g));
  assert.deepEqual(toasts.map(([, type]) => type), ['success', 'error', 'info', 'warning', 'points']);
  for (const [, type, day, night] of toasts) {
    readable(WHITE, named(day), type);
    readable(WHITE, named(night), `${type}, dark`);
  }
});

test('the sale page on return requests', () => {
  const page = read('pages/sales/[id].tsx');
  const [, day, night] = /<main className="[^"]*?bg-\[(#\w+)\] dark:bg-\[(#\w+)\]/.exec(page)!;
  const boxes = page.split('\n').filter((line, i, lines) => /Holds & shipping</.test(lines[i + 1] ?? ''));
  assert.equal(boxes.length, 2);
  for (const box of boxes) {
    const [on, off] = Array.from(box.matchAll(/text-\[rgba\((\d+),(\d+),(\d+),([\d.]+)\)\]/g)).map(([, r, g, b, a]) => [[r, g, b].map(Number), Number(a)] as const);
    assert.match(box, /bg-black\/5 dark:bg-white\/5/);
    for (const [[text, alpha], behind, mode] of [[on, over(BLACK, 0.05, hex(day)), 'light'], [off, over(WHITE, 0.05, hex(night)), 'dark']] as const) {
      readable(over(text, alpha, behind), behind, mode);
    }
  }
});

test('the return window in the settings', () => {
  const [, text, dark] = /<p className="text-xs text-(\S+) dark:text-(\S+)">Shoppers can send a return request/.exec(read('pages/organizer/settings.tsx'))!;
  readable(named(text), named('amber-50'), 'light');
  readable(named(dark), over(named('amber-900'), 0.1, named('gray-800')), 'dark');
});

test('Payouts and Orders: every gray, red and green text on the white, light and dark boxes', () => {
  for (const file of ['pages/organizer/payouts.tsx', 'pages/organizer/orders.tsx', 'components/RefundDialog.tsx', 'components/OrganizerReturnRequests.tsx', 'components/ShowOlder.tsx']) {
    let seen = 0;
    for (const [classes] of Array.from(read(file).matchAll(/(?<=["'`])[^"'`]*\btext-(?:gray|red|green)-\d+[^"'`]*(?=["'`])/g))) {
      const day = /(?<![\w:-])text-((?:gray|red|green)-\d+)/.exec(classes)?.[1];
      const night = /(?<![\w:-])dark:text-((?:gray|red|green)-\d+)/.exec(classes)?.[1];
      if (!day || /(?<![\w:-])bg-|text-lg/.test(classes)) continue; // on a color of its own, or the large figures
      seen++;
      readable(named(day), named('gray-50'), `${file}: ${classes}`);
      assert.ok(night, `${file} has no dark color: ${classes}`);
      readable(named(night), named('gray-700'), `${file}, dark: ${classes}`);
    }
    assert.ok(seen > 0, file);
  }
});
