/**
 * One page per city: /city/saint-louis-mo and /city/st-louis-mo were both live (2026-12-29).
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { middleware } from '../../middleware';
import { goneSaleRedirectPath } from '../seo/salePage';

const event = { waitUntil: () => undefined } as any;
const visit = async (path: string) => {
  const res = await middleware(new NextRequest(`https://finda.sale${path}`), event);
  return { status: res.status, to: res.headers.get('location'), served: res.headers.get('x-middleware-rewrite') };
};

test('the other spelling goes to the one page with a 308, on every kind of city page', async () => {
  for (const [from, to] of [
    ['/city/saint-louis-mo', '/city/st-louis-mo'],
    ['/city/saint-louis-mo/estate-sales', '/city/st-louis-mo/estate-sales'],
    ['/city/St.%20Louis-MO', '/city/st-louis-mo'],
    ['/this-weekend/saint-paul-mn', '/this-weekend/st-paul-mn'],
    ['/companies/saint-louis-mo?utm_source=x', '/companies/st-louis-mo?utm_source=x'],
    ['/companies/ft-worth-tx', '/companies/fort-worth-tx'],
    ['/city/saint-louis-mo/', '/city/st-louis-mo'],
    ['/city/Saint-Louis-MO', '/city/st-louis-mo'],
    ['/city/SAINT-LOUIS-MO/yard-sales', '/city/st-louis-mo/yard-sales'],
    ['/this-weekend/saint-louis-mo/', '/this-weekend/st-louis-mo'],
    ['/city/mt-vernon-ny', '/city/mount-vernon-ny'],
    ['/city/mc-donald-tn', '/city/mcdonald-tn'],
    ['/companies/mc-kees-rocks-pa', '/companies/mckees-rocks-pa'],
    ['/city/sault-sainte-marie-mi', '/city/sault-ste-marie-mi'],
  ]) {
    assert.deepEqual(await visit(from), { status: 308, to: `https://finda.sale${to}`, served: null }, from);
    assert.equal((await visit(to)).to, null, `${to} is the end of the road`);
  }
});

test('other addresses stay where they are', async () => {
  for (const path of ['/city/grand-rapids-mi', '/city/spanish-fort-al', '/city/mt-view-ca', '/city/rocky-mount-nc', '/organizers/saint-louis-mo', '/sales/saint-louis-mo']) {
    assert.equal((await visit(path)).to, null, path);
  }
});

test('the St. Louis company page is one of the prebuilt ones', async () => {
  assert.equal((await visit('/companies/st-louis-mo')).served, null);
  assert.match((await visit('/companies/oklahoma-city-ok')).served ?? '', /internal-ssr\/companies\/oklahoma-city-ok/);
});

test('a removed sale filed under the other spelling leads straight to the page', () => {
  assert.equal(goneSaleRedirectPath({ code: 'SALE_GONE', citySlug: 'saint-louis-mo' }), '/city/st-louis-mo');
});
