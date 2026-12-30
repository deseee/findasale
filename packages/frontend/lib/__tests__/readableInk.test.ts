/**
 * Printed tags and signs stay readable: dark on white paper, whatever the theme and the organizer's brand color.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { brandInkOnPaper, contrast, inkOnBrand } from '../readableInk';

test('contrast matches the known extremes', () => {
  assert.equal(contrast('#000', '#ffffff'), 21);
  assert.equal(contrast('#C2410C', '#c2410c'), 1);
  assert.equal(contrast('red', '#ffffff'), null);
});

test('a brand color is used where it can be read, and replaced where it cannot', () => {
  assert.equal(brandInkOnPaper('#1f2937'), '#1f2937');
  assert.equal(inkOnBrand('#1f2937'), '#ffffff');
  for (const pale of ['#FDE047', '#ffffff', '#f5c542']) {
    assert.ok(contrast(brandInkOnPaper(pale), '#ffffff')! >= 4.5, pale);
    assert.ok(contrast(inkOnBrand(pale), pale)! >= 4.5, pale);
  }
});

test('the print kit previews are paper in both themes, with badges that can be read', () => {
  const page = fs.readFileSync(path.join(process.cwd(), 'pages/organizer/print-kit/[saleId].tsx'), 'utf8');
  const sheets = page.split('\n').filter((line) => /className=.*\b(yard-sign|print-container|qr-full-page) .*rounded-lg/.test(line));
  assert.equal(sheets.length, 5);
  for (const sheet of sheets) assert.ok(sheet.includes('${PAPER}') && !sheet.includes('dark:'), sheet);
  const badges = Array.from(page.slice(page.indexOf('CONDITION_TAG_COLORS'), page.indexOf('const ConditionBadge')).matchAll(/#[0-9a-f]{6}/g));
  assert.equal(badges.length, 4);
  for (const [color] of badges) assert.ok(contrast(color, '#ffffff')! >= 4.5, color);
});
