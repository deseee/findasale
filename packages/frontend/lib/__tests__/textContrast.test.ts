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

test('the email preview is paper in both themes, with text that can be read on it, and so is the weather line', () => {
  const composer = read('components/BroadcastComposer.tsx');
  const mail = composer.slice(composer.indexOf('Email body: always parchment'), composer.indexOf('Push preview ------'));
  assert.ok(mail.length > 500);
  assert.doesNotMatch(mail, /dark:|text-warm-500/); // text-warm-500 turns light in the dark theme
  const over = (alpha: number, paper: string) => {
    const [ink, below] = ['#1A1814', paper].map((hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)));
    return '#' + ink.map((c, i) => Math.round(c * alpha + below[i] * (1 - alpha)).toString(16).padStart(2, '0')).join('');
  };
  const alphas = [...Array.from(mail.matchAll(/text-\[#1A1814\]\/(\d+)/g)).map(([, a]) => Number(a) / 100), ...Array.from(mail.matchAll(/rgba\(26,24,20,([\d.]+)\)/g)).map(([, a]) => Number(a))];
  assert.equal(alphas.length, 5);
  for (const alpha of alphas) for (const paper of ['#E8E2D6', '#F4EFE7', '#FBF8F2']) assert.ok(contrast(over(alpha, paper), paper)! >= 4.5, `${alpha} on ${paper}`);
  assert.ok(contrast('#9CA3AF', '#374151')! < 4.5); // gray-400 on the right end of the strip, gray-700
  assert.doesNotMatch(read('components/WeatherStrip.tsx'), /dark:text-gray-400/);
});

test('the age on the sign-up page is the age the server asks for', () => {
  assert.match(read('pages/register.tsx'), /required to verify you&apos;re 18 or older/);
  assert.match(read('../backend/src/controllers/authController.ts'), /You must be 18 or older to use FindA\.Sale\./);
  assert.match(read('pages/terms.tsx'), /at least 18 years old to create an account/);
});

test('the bar for the selected holds wraps on a phone, so Mark Sold stays on the screen', () => {
  const bar = read('pages/organizer/holds.tsx').split('{/* Batch action bar */}')[1].split('Mark Sold')[0];
  assert.match(bar, /<div className="flex flex-wrap gap-2 min-w-0 sm:ml-auto">/);
});

test('badges on photos have a solid background, the same in both themes', () => {
  for (const file of ['pages/shopper/rare-finds.tsx', 'components/RareFindsFeed.tsx']) {
    const badges = read(file).split('const rarityColor')[1].split('};')[0];
    assert.doesNotMatch(badges, /dark:/, file);
  }
  assert.match(read('components/SocialProofBadge.tsx'), /rounded-full bg-white dark:bg-gray-900 /);
});

test('faint text on the light theme does not come back', () => {
  // The old muted colors are 2:1 and 2.5:1 on white. Left: the dark footer, dark overlays, icons, separators and disabled buttons.
  assert.ok(contrast('#C4B69E', '#ffffff')! < 4.5 && contrast('#9CA3AF', '#ffffff')! < 4.5);
  const faint = /<(p|label|th|td)\b[^>]*(?<![\w:-])text-(warm|gray)-400(?![\d/])/;
  const onDark = /^(components\/(Layout|RapidCapture)|pages\/organizers\/\[id\])\.tsx:/;
  assert.deepEqual(using(faint).filter((where) => !onDark.test(where)), []);
});

test('white text on the home and trending banners and on the notification count is 4.5:1', () => {
  for (const orange of ['#C2410C', '#9A3412', '#7C2D12']) assert.ok(contrast('#ffffff', orange)! >= 4.5, orange);
  assert.match(read('pages/index.tsx'), /from-orange-700 to-orange-800 dark:to-orange-900 text-white/);
  assert.match(read('pages/trending.tsx'), /from-amber-600 to-amber-700 text-white/);
  assert.ok(contrast('#ffffff', '#DC2626')! >= 4.5); // red-600
  assert.match(read('components/NotificationBell.tsx'), /bg-red-600 text-white text-xs font-bold/);
});

test('a light box without a dark one never holds text that turns light in the dark theme', () => {
  // On the same element. dark:!bg- counts as a dark background too.
  const light = /(?<![\w:-])bg-(white|(warm|gray|red|green|amber|blue)-(50|100|200|300))(?![\w/])/;
  const lightText = /dark:text-(white|[a-z]+-(50|100|200|300))(?![\w/])|(?<![\w:-])text-warm-500(?![\d/])/;
  const faulty = lines.filter(({ text }) => light.test(text) && lightText.test(text) && !/dark:!?(bg|from)-/.test(text));
  assert.deepEqual(faulty.map(({ where }) => where), []);
});
