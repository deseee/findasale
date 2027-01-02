/**
 * How many sales can be live at once, and how many items a sale can have: every page, guide and help text says what the server
 * allows. The guide to the plans and the upgrade window sold PRO with unlimited sales, while the server stops at 3. The text for
 * assistants (llms.txt) had 200 and 500 items per sale, while the server counts none.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { nextPlanUp } from '../salesLimit';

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

test('no plan has a limit on the items in a sale, and no text says one has', () => {
  const server = read('../backend/src/constants/tierLimits.ts');
  assert.deepEqual(server.match(/(?<=itemsPerSale: )[\w.]+/g), ['number', ...Array(4).fill('Number.MAX_SAFE_INTEGER')]); // a limit: change the texts below too

  assert.match(read('public/llms.txt'), /SIMPLE[^\n]*unlimited items per sale,[^\n]*\n- PRO[^\n]*unlimited items per sale,[^\n]*\n- TEAMS[^\n]*unlimited items\/sales/);
  assert.match(read('data/guides/entries/choose-a-plan.ts'), /- Unlimited items per sale/);
  assert.match(read('pages/pricing.tsx'), /'Unlimited items per sale, 5 photos each',[\s\S]*'3 concurrent sales, unlimited items each',[\s\S]*Unlimited Items\*/);
  assert.match(read('components/TierComparisonTable.tsx'), /name: 'Item uploads per sale',\s+simple: 'Unlimited',\s+pro: 'Unlimited',\s+teams: 'Unlimited\*'/);
  assert.match(read('pages/faq.tsx'), /run one sale at a time with unlimited items/);

  const files = (dir: string): string[] =>
    fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((f) =>
      f.isDirectory() ? (f.name === 'blog' ? [] : files(`${dir}/${f.name}`)) : /\.(tsx?|txt)$/.test(f.name) ? [`${dir}/${f.name}`] : []); // the blog names the limits of others
  const found = ['data', 'components', 'pages', 'public', '../shared/src'].flatMap(files).flatMap((name) =>
    read(name).split('\n').filter((line) => /\b\d[\d,]* items per sale|\), \d[\d,]* items,|items? limit reached|items max for your tier/i.test(line)).map((line) => `${name}: ${line.trim()}`));
  assert.deepEqual(found, ["pages/shopper/ranks.tsx: 'Auto-confirm 2 items per sale',"]); // holds a shopper may have
});

test('at the limit, each plan is offered the one above it, and the top plan none', () => {
  assert.equal(nextPlanUp('SIMPLE')?.name, 'PRO');
  assert.match(nextPlanUp('SIMPLE')!.sales, /up to 3 sales/);
  assert.equal(nextPlanUp('PRO')?.name, 'TEAMS');
  assert.match(nextPlanUp('PRO')!.sales, /no limit/);
  for (const tier of ['TEAMS', 'ENTERPRISE', '', undefined]) assert.equal(nextPlanUp(tier), null);
  for (const page of ['pages/organizer/create-sale.tsx', 'pages/organizer/edit-sale/[id].tsx']) {
    assert.match(read(page), /Upgrade to \{planUp\.name\}/, page);
    assert.doesNotMatch(read(page), /Upgrade to PRO/, page);
  }
});
