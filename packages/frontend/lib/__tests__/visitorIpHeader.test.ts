/**
 * visitorIpHeader: the signed visitor address sent to the backend with sign-up, login and password requests.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { signVisitorIp, withSignedVisitorIp, VISITOR_IP_HEADER } from '../visitorIpHeader';

const SECRET = 'unit-test-shared-secret';
const NOW = Date.UTC(2026, 11, 27, 19, 0, 0);

test('produces the fixed value the backend test accepts', async () => {
  assert.equal(await signVisitorIp('198.51.100.7', SECRET, false, NOW), 'v1.1798398000.MTk4LjUxLjEwMC43.b.HW3ZfiqospVhMbKZRT5ZkqBT3aZmuOdrTeJ30f8BCm8');
});

test('replaces a header sent by the visitor and keeps the rest of the request', async () => {
  const out = await withSignedVisitorIp(
    new Headers({ 'x-real-ip': '198.51.100.7', [VISITOR_IP_HEADER]: 'forged', cookie: 'a=b', 'content-type': 'application/json' }), SECRET);
  assert.match(out.get(VISITOR_IP_HEADER) ?? '', /^v1\.\d+\.MTk4LjUxLjEwMC43\./);
  assert.match(out.get(VISITOR_IP_HEADER) ?? '', /\.s\.[\w-]+$/); // no user agent: not a browser
  assert.equal(out.get('cookie'), 'a=b');
  assert.equal(out.get('content-type'), 'application/json');
});

test('without an address or a secret the request goes through unsigned, and a forged header is still dropped', async () => {
  for (const [headers, secret] of [
    [{ [VISITOR_IP_HEADER]: 'forged' }, SECRET],
    [{ 'x-real-ip': '198.51.100.7', [VISITOR_IP_HEADER]: 'forged' }, undefined],
  ] as Array<[Record<string, string>, string | undefined]>) {
    assert.equal((await withSignedVisitorIp(new Headers(headers), secret)).has(VISITOR_IP_HEADER), false);
  }
});

test('middleware runs on the sign-up and login routes and not on the ones every page view calls', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'middleware.ts'), 'utf8');
  const m = src.match(/source: '\/api\/auth\/\(([^)]+)\)'/);
  assert.ok(m, 'no /api/auth matcher in middleware.ts');
  const routes = m[1].split('|');
  for (const r of ['register', 'login', 'oauth', 'forgot-password', 'verify-email']) assert.ok(routes.includes(r), r);
  for (const r of ['me', 'refresh', 'logout']) assert.ok(!routes.includes(r), r);
});

test('middleware signs the payment, contact, claim, photo search and sign-up forms, and nothing the extension or a webhook calls', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'middleware.ts'), 'utf8');
  // The /api sources are plain patterns with one or two groups, so each is a valid regular expression as written.
  const sources = Array.from(src.matchAll(/\{ source: '(\/api\/[^']+)' \}/g)).map((m) => new RegExp(`^${m[1]}$`));
  const runs = (path: string) => sources.some((re) => re.test(path));
  for (const path of [
    '/api/auth/register', '/api/square-payment/create-payment', '/api/square-payment/create-cart-payment', '/api/contact',
    '/api/organizers/abc123/claim', '/api/organizers/abc123/claim-oauth', '/api/search/visual', '/api/search/notify',
    '/api/planner/chat', '/api/digest/subscribe', '/api/notifications/subscribe', '/api/notifications/subscribe-guest',
    // Every public write of a consignor link (backend routes/consignorIntake.ts and routes/consignors.ts)
    '/api/consignor-intake/tok/submit', '/api/consignors/payout-account/confirm',
    ...['square/start', 'square/callback', 'square/refresh', 'square/disconnect', 'square/resend-confirmation', 'data-removal-request', 'agreement/accept']
      .map((action) => `/api/consignors/portal/tok/${action}`),
  ]) assert.ok(runs(path), path);
  for (const path of [
    '/api/auth/refresh', '/api/auth/me', '/api/extension/items', '/api/extension/logs', '/api/users/me', '/api/search',
    '/api/consignors/portal/tok', '/api/consignors/portal/tok/square', '/api/consignors/abc123', '/api/consignors/abc123/payout-account/confirm',
    '/api/notifications/inbox', '/api/organizers/me', '/api/square/webhook', '/api/webhooks/square', '/api/items/abc123',
  ]) assert.ok(!runs(path), path);
  assert.ok(src.includes("if (/^\\/api\\//i.test(pathname)) {"), 'a listed /api path must reach the signing step');
});

test('no public consignor write is left out: the backend routes that need no login are the ones listed', () => {
  const read = (...parts: string[]) => readFileSync(join(__dirname, '..', '..', '..', ...parts), 'utf8');
  const { pathToRegexp } = require('next/dist/compiled/path-to-regexp');
  const sources = Array.from(read('frontend', 'middleware.ts').matchAll(/\{ source: '(\/api\/consignor[^']+)' \}/g)).map((m) => pathToRegexp(m[1]) as RegExp);
  const consignors = read('backend', 'src', 'routes', 'consignors.ts');
  const publicWrites = Array.from(consignors.matchAll(/router\.post\(\s*'(\/(?:portal\/:token|payout-account)[^']*)'/g)).map((m) => `/api/consignors${m[1]}`);
  assert.equal(publicWrites.length, 8);
  for (const path of [...publicWrites, '/api/consignor-intake/:token/submit']) {
    assert.ok(sources.some((re) => re.test(path.replace(':token', 'cm123abc'))), path);
  }
});

test('middleware also signs account and admin calls, but only ones no current browser sent', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'middleware.ts'), 'utf8');
  const m = src.match(/source: '(\/api\/\(admin[^']+)',\s+missing: \[\{ type: 'header', key: 'sec-fetch-site' \}\]/);
  assert.ok(m, 'no matcher for scripted account and admin calls in middleware.ts');
  const re = new RegExp(`^${m[1]}$`);
  for (const path of ['/api/admin/users', '/api/internal/jobs/run', '/api/disputes/admin', '/api/users/me', '/api/square-connect/callback']) assert.ok(re.test(path), path);
  for (const path of ['/api/extension/items', '/api/auth/refresh', '/api/square/webhook', '/api/items/abc123', '/api/upload/photo']) assert.ok(!re.test(path), path);
});

test('middleware signs an address written in capitals too, and still none that a page calls', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'middleware.ts'), 'utf8');
  const sources = Array.from(src.matchAll(/\{ source: '([^']*A-Z[^']*|[^']*\[Aa\][^']*)' \}/g)).map((m) => new RegExp(`^${m[1]}$`));
  assert.equal(sources.length, 3);
  const runs = (path: string) => sources.some((re) => re.test(path));
  for (const path of ['/API/admin/users', '/Api/users/me', '/api/Admin/users', '/api/INTERNAL/jobs/run', '/api/auth/Login']) assert.ok(runs(path), path);
  for (const path of ['/api/admin/users', '/api/auth/me', '/api/auth/refresh', '/api/auth/callback/google', '/api/items/AbC123', '/api/extension/items/AbC/removed', '/sales/AbC']) {
    assert.ok(!runs(path), path);
  }
});
