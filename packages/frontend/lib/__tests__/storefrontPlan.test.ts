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
    React.createElement(StorefrontPlanNotice, { refusal: { upgradeUrl: '/pricing' }, onDismiss: () => {}, children: 'Upgrade to copy this storefront.' })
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
