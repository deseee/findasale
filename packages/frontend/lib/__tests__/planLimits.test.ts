/**
 * How many sales can be live at once: every page, guide and help text says what the server allows. The guide to the plans and
 * the upgrade window sold PRO with unlimited sales, while the server stops at 3.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(__dirname, '../..');
const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');

test('the number of sales at once is the one of the server, for every plan', () => {
  const server = read('../backend/src/constants/tierLimits.ts');
  const limit = (tier: string) => new RegExp(`\\n  ${tier}: \\{[^}]*?maxConcurrentSales: ([\\w.]+)`).exec(server)![1];
  assert.deepEqual(['SIMPLE', 'PRO', 'TEAMS'].map(limit), ['1', '3', 'Number.MAX_SAFE_INTEGER']); // another number: change the texts below too

  const plans = read('data/guides/entries/choose-a-plan.ts');
  assert.match(plans, /- One active sale at a time/);
  assert.match(plans, /- Up to 3 active sales at a time/);
  assert.match(plans, /- No limit on active sales/);
  assert.match(plans, /1 on Simple, 3 on Pro, no limit on Teams/);
  assert.match(read('pages/pricing.tsx'), /'1 active sale at a time',[\s\S]*'3 concurrent sales, [\s\S]*'Unlimited sales\*/);
  assert.match(read('components/TierComparisonTable.tsx'), /name: 'Concurrent sales',\s+simple: '1',\s+pro: '3',\s+teams: 'Unlimited\*'/);
  assert.match(read('components/AlaCartePublishModal.tsx'), /Run up to 3 sales at once/);
  assert.match(read('pages/faq.tsx'), /run one sale at a time[^\n]*PRO \(\$29\/month\) runs up to 3 sales at once[^\n]*\n[^\n]*TEAMS \(\$79\/month\) has no limit on sales at once/);
  assert.match(read('public/llms.txt'), /SIMPLE[^\n]*1 active sale,[^\n]*\n- PRO[^\n]*3 concurrent sales,[^\n]*\n- TEAMS[^\n]*unlimited items\/sales/);
});

test('and nothing sells unlimited sales outside TEAMS', () => {
  const files = (dir: string): string[] =>
    fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((f) =>
      f.isDirectory() ? files(`${dir}/${f.name}`) : /\.(tsx?|txt)$/.test(f.name) ? [`${dir}/${f.name}`] : []);
  const found = ['data', 'components', 'pages', 'public'].flatMap(files).flatMap((name) =>
    read(name).split('\n').filter((line) => /unlimited (?:simultaneous |concurrent |active )?sales|unlimited on pro/i.test(line)).map((line) => `${name}: ${line.trim()}`));
  assert.deepEqual(found.map((line) => line.split(':')[0]).sort(), ['pages/organizer/subscription.tsx', 'pages/pricing.tsx', 'pages/pricing.tsx'], found.join('\n'));
  const pricing = read('pages/pricing.tsx');
  assert.ok(pricing.search(/unlimited sales/i) > pricing.indexOf("id: 'TEAMS'"));
  const teams = read('pages/organizer/subscription.tsx');
  assert.ok(teams.indexOf('Unlimited concurrent sales') > teams.indexOf('Upgrade to TEAMS ($79/month)'));
});
