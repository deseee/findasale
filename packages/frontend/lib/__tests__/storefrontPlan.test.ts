/**
 * A new storefront needs the TEAMS plan. Whoever is refused gets the way to upgrade on every page that can be refused.
 * Closing and reopening one that exists is the same on every plan, so no page warns about the plan there.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import StorefrontPlanNotice from '../../components/StorefrontPlanNotice';
import { storefrontRefusal } from '../storefrontPlan';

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

test('every page that copies a sale shows it', () => {
  for (const name of ['pages/organizer/dashboard.tsx', 'components/CommandCenterCard.tsx']) {
    assert.match(read(name), /storefrontRefusal\(error\)/, name); // "Retail Mode requires TEAMS tier" in a toast, and no link
    assert.match(read(name), /<StorefrontPlanNotice refusal=\{refusedStorefront\}/, name);
  }
  assert.match(read('pages/organizer/edit-sale/[id].tsx'), /<StorefrontPlanNotice refusal=\{storefrontPlanError\}/);
  // "Save draft" on create-sale only had a toast. It can be pressed on any step, so the notice is above the steps.
  const create = read('pages/organizer/create-sale.tsx');
  assert.match(create, /setDraftRefusal\(storefrontRefusal\(error\)\)/);
  assert.match(create, /<StorefrontPlanNotice refusal=\{draftRefusal\}[\s\S]*?\{currentStep === 1 && \(/);
});

test('closing and reopening ask the same of everyone, and say nothing about the plan', () => {
  for (const name of ['pages/organizer/dashboard.tsx', 'components/CommandCenterCard.tsx', 'pages/organizer/edit-sale/[id].tsx']) {
    const source = read(name);
    assert.match(source, /status: (?:'ENDED'|newStatus) \}/, name);
    assert.match(source, /Close this sale early\? You can reopen it later from your dashboard\./, name);
    assert.doesNotMatch(source, /Close this storefront|[Rr]eopen(?:ing)? (?:it|a storefront)[^.\n]*(?:TEAMS|upgrad)/, name);
  }
  // The guide too.
  const guide = read('data/guides/entries/retail-mode.ts');
  assert.match(guide, /You can also close the storefront and reopen it later\./);
  assert.match(guide, /You can still edit it, close it and reopen it, or change it into a sale with dates\./);
  assert.doesNotMatch(guide, /[Rr]eopening[^.\n]*TEAMS/);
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
