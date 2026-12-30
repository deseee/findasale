/**
 * Colors that were too faint to read (WCAG AA, 4.5:1) do not come back.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { contrast } from '../readableInk';

const root = process.cwd();
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const files = (dir: string): string[] =>
  fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(`${dir}/${entry.name}`) : entry.name.endsWith('.tsx') ? [`${dir}/${entry.name}`] : []);
const lines = ['components', 'pages'].flatMap(files).flatMap((file) =>
  read(file).split('\n').map((text, index) => ({ where: `${file}:${index + 1}`, text })));
const using = (pattern: RegExp) => lines.filter(({ text }) => pattern.test(text)).map(({ where }) => where);

test('the muted warm text can be read on every light background, and is lightened in the dark theme', () => {
  const muted = /warm: \{[\s\S]*?500: '(#[0-9A-F]{6})'/i.exec(read('tailwind.config.js'))![1];
  for (const background of ['#ffffff', '#FDFCFB', '#F9F7F4', '#F0EBE3']) assert.ok(contrast(muted, background)! >= 4.5, background);
  const dark = /\.dark \.text-warm-500 \{ color: (#[0-9A-F]{6}); \}/i.exec(read('styles/globals.css'))![1];
  for (const background of ['#111827', '#1f2937', '#374151']) assert.ok(contrast(dark, background)! >= 4.5, background);
  assert.deepEqual(using(/dark:text-warm-500(?![\d/])/), []);
});

test('white text never lies on the light greens', () => {
  assert.ok(contrast('#ffffff', '#16A34A')! < 4.5); // green-600
  assert.ok(contrast('#ffffff', '#15803D')! >= 4.5); // green-700
  assert.deepEqual(using(/(?<![\w:-])bg-green-(500|600)(?![\d/])[^"'`]*text-white|text-white[^"'`]*(?<![\w:-])bg-green-(500|600)(?![\d/])/), []);
  assert.deepEqual(using(/(?<![\w:-])bg-\[#8fb897\][^"'`]*text-white/i), []);
  assert.deepEqual(using(/(?<![\w:-])text-\[#8fb897\](?! rounded| focus|[^"]*focus:ring)/i), []);
});

test('badges on photos have a solid background, the same in both themes', () => {
  for (const file of ['pages/shopper/rare-finds.tsx', 'components/RareFindsFeed.tsx']) {
    const badges = read(file).split('const rarityColor')[1].split('};')[0];
    assert.doesNotMatch(badges, /dark:/, file);
  }
  assert.match(read('components/SocialProofBadge.tsx'), /rounded-full bg-white dark:bg-gray-900 /);
});
