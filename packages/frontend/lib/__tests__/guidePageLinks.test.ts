// The guides (and the support chat, which answers from them) send people to addresses; each must be a page. Run: pnpm test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(__dirname, '../..');
const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]);

const routes = files(path.join(root, 'pages')).map((f) => {
  const route = path.relative(path.join(root, 'pages'), f).split(path.sep).join('/').replace(/\.tsx?$/, '').replace(/(^|\/)index$/, '');
  return new RegExp(`^/${route.replace(/\[[^\]]*\]/g, 'x__')
    .replace(/x__/g, '[^/]+')}$`);
});
const rewrites = [...fs.readFileSync(path.join(root, 'next.config.js'), 'utf8').matchAll(/source:\s*'([^']+)'/g)].map((m) => m[1]);

test('every organizer and shopper address in a guide opens a page', () => {
  const missing: string[] = [];
  for (const file of files(path.join(root, 'data/guides'))) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/\/(?:organizer|shopper)\/[A-Za-z0-9_\/-]*[A-Za-z0-9]/g)) {
      const url = m[0];
      if (!routes.some((r) => r.test(url)) && !rewrites.includes(url)) missing.push(`${url} (${path.basename(file)})`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});
