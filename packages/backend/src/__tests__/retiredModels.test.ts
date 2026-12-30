/**
 * No code calls a Claude model that Anthropic has retired: such a call fails every time, and the support chat did that. The
 * price table in lib/aiCostTracker.ts still knows the old ones, for what was spent on them.
 */
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(__dirname, '../../../..');
const RETIRED = /\bclaude-(?:3|2|instant)\b/i;
const PRICE = /^\s*\{ match: \(m\) => m\.startsWith\('claude-3-[a-z0-9-]+'\),\s+rate: /;

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (/^(node_modules|dist|build|coverage|__tests__|tests)$|^\./.test(e.name)) return [];
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(tsx?|jsx?|mjs|cjs|py)$/.test(e.name) ? [p] : [];
  });
}

test('no source file names a retired Claude model', () => {
  const files = ['packages', 'services', 'scripts', 'extension'].flatMap((d) => sources(path.join(ROOT, d)));
  const name = (file: string) => path.relative(ROOT, file).replace(/\\/g, '/');
  expect(files.map(name)).toContain('packages/backend/src/controllers/supportController.ts');
  const found = files.flatMap((file) =>
    fs.readFileSync(file, 'utf8').split('\n').flatMap((line, i) =>
      RETIRED.test(line) && !(name(file) === 'packages/backend/src/lib/aiCostTracker.ts' && PRICE.test(line)) ? [`${name(file)}:${i + 1} ${line.trim().slice(0, 120)}`] : []));
  expect(found).toEqual([]);
});
