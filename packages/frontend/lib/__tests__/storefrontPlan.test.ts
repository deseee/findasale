/**
 * A storefront needs the TEAMS plan. Whoever is refused gets the way to upgrade on every page that can be refused, and
 * whoever closes one is told first that it can't be reopened without that plan.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import StorefrontPlanNotice from '../../components/StorefrontPlanNotice';
import { closeSaleMessage, storefrontRefusal } from '../storefrontPlan';

const read = (name: string) => fs.readFileSync(path.join(__dirname, '../..', name), 'utf8');

test('the server says Storefront, the word the pages use', () => {
  const server = read('../backend/src/controllers/saleController.ts');
  assert.match(server, /message: 'Storefront requires TEAMS tier',\s+code: 'RETAIL_MODE_REQUIRES_TEAMS',/);
  for (const name of ['../backend/src/controllers/saleController.ts', 'pages/organizer/create-sale.tsx']) assert.doesNotMatch(read(name), /'Retail Mode requires/);
});

test('only that refusal shows the plan message', () => {
  const refused = (data: object) => ({ response: { status: 403, data } });
  assert.deepEqual(storefrontRefusal(refused({ code: 'RETAIL_MODE_REQUIRES_TEAMS', upgradeUrl: '/plans' })), { upgradeUrl: '/plans' });
  assert.deepEqual(storefrontRefusal(refused({ code: 'RETAIL_MODE_REQUIRES_TEAMS' })), { upgradeUrl: '/pricing' });
  for (const other of [refused({ code: 'EMAIL_NOT_VERIFIED' }), refused({ message: 'x' }), new Error('Network Error'), null]) assert.equal(storefrontRefusal(other), null);
});

test('the notice links to the upgrade', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      StorefrontPlanNotice,
      { refusal: { upgradeUrl: '/pricing' }, onDismiss: () => {} } as React.ComponentProps<typeof StorefrontPlanNotice>,
      'Upgrade to copy this storefront.'
    )
  );
  assert.match(html, /role="alert"/);
  assert.match(html, /Storefront requires TEAMS.*An always-on Storefront is a TEAMS-tier feature\. Upgrade to copy this storefront\./);
  assert.match(html, /<a [^>]*href="\/pricing"[^>]*>Upgrade to TEAMS<\/a>/);
});

test('every page that copies a sale shows it, and both dashboards tell apart what is refused', () => {
  for (const name of ['pages/organizer/dashboard.tsx', 'components/CommandCenterCard.tsx']) {
    assert.match(read(name), /storefrontRefusal\(error\)/, name); // "Retail Mode requires TEAMS tier" in a toast, and no link
    assert.match(read(name), /<StorefrontPlanNotice refusal=\{refusedStorefront\}/, name);
  }
  assert.match(read('pages/organizer/edit-sale/[id].tsx'), /<StorefrontPlanNotice refusal=\{storefrontPlanError\}/);
  // "Save draft" on create-sale only had a toast. It can be pressed on any step, so the notice is above the steps.
  const create = read('pages/organizer/create-sale.tsx');
  assert.match(create, /setDraftRefusal\(storefrontRefusal\(error\)\)/);
  assert.match(create, /<StorefrontPlanNotice refusal=\{draftRefusal\}[\s\S]*?\{currentStep === 1 && \(/);
  assert.match(read('pages/organizer/dashboard.tsx'), /showPublishError\(error, 'Failed to clone sale'\)/);
});

test('closing a storefront says that reopening needs TEAMS, to everyone who does not have it', () => {
  const REOPEN = 'Close this sale early? You can reopen it later from your dashboard.';
  const below = { hasTeams: false, tierKnown: true };
  assert.equal(closeSaleMessage('YARD', below), REOPEN);
  assert.equal(closeSaleMessage(undefined, below), REOPEN);
  assert.equal(closeSaleMessage('RETAIL', { hasTeams: true, tierKnown: true }), REOPEN);
  // An owner who went to a lower plan, and one who claimed an imported shop and never had TEAMS.
  assert.match(closeSaleMessage('RETAIL', below), /Reopening it needs the TEAMS plan, which you don't have now\. .* after upgrading\./);
  // Right after a claim the plan may not be known yet: the rule, and nothing about what they have.
  assert.equal(closeSaleMessage('RETAIL', { hasTeams: false, tierKnown: false }), 'Close this storefront? Reopening it needs the TEAMS plan.');
});

test('all three places that close a sale ask with it', () => {
  const pages = ['pages/organizer/dashboard.tsx', 'components/CommandCenterCard.tsx', 'pages/organizer/edit-sale/[id].tsx'];
  for (const name of pages) {
    const source = read(name);
    assert.match(source, /status: (?:'ENDED'|newStatus) \}/, name);
    assert.match(source, /closeSaleMessage\((?:sale|activeSale)\.saleType, \{ hasTeams: canAccess\('TEAMS'\), tierKnown \}\)/, name);
    assert.doesNotMatch(source, /You can reopen it later/, name);
  }
  // The command center gets the kind of sale from its own endpoint.
  assert.match(read('../backend/src/services/commandCenterService.ts'), /saleType: sale\.saleType,/);
});

test('no guide, price or help text sells a storefront on another plan, or sends anyone to Settings for it', () => {
  const guide = read('data/guides/entries/retail-mode.ts');
  assert.match(guide, /Retail Mode requires the \*\*TEAMS\*\* plan/); // "requires the **PRO tier** or higher"
  assert.match(guide, /choose \*\*Storefront\*\* as the sale type/); // "Go to **Settings** ... Toggle **Retail Mode** on"
  assert.doesNotMatch(guide, /toggle|auto-renew|every 7 days|Go to (?:\*\*)?Settings/i); // nothing renews a storefront, and there is no interval

  const files = (dir: string): string[] =>
    fs.readdirSync(path.join(__dirname, '../..', dir), { withFileTypes: true }).flatMap((f) =>
      f.isDirectory() ? files(`${dir}/${f.name}`) : /\.tsx?$/.test(f.name) ? [`${dir}/${f.name}`] : []);
  const texts = ['data', 'components'].flatMap(files).concat(
    ['pages/pricing.tsx', 'pages/faq.tsx', 'pages/support.tsx', 'pages/guide.tsx', '../backend/src/controllers/supportController.ts']);
  assert.ok(texts.length > 100);
  for (const name of texts) {
    const text = read(name);
    assert.doesNotMatch(text, /(?:Retail Mode|[Ss]torefronts?\b)[^.\n]*\bPRO(?:\*\*)? (?:and TEAMS|or TEAMS|tier|plan|or higher)/, name);
    assert.doesNotMatch(text, /Shop Mode|All plans support all sale types/, name); // Shop Mode was its name until April 2026
  }
  // Where the plans are listed, it is under TEAMS.
  const pricing = read('pages/pricing.tsx');
  assert.ok(pricing.indexOf('Retail Mode:') > pricing.indexOf("id: 'TEAMS'"));
});
