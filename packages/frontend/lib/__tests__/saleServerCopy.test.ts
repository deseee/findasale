/**
 * What the server sends for a sale page (2026-12-30). The body was the same grey placeholder for every sale, and /api/, where the
 * page fetched the rest, is closed to search engines, so Google saw thousands of identical pages.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime';
import { HeadManagerContext } from 'next/dist/shared/lib/head-manager-context.shared-runtime';
import SaleDetailPage, { getStaticProps } from '../../pages/sales/[id]';
import { ToastProvider } from '../../components/ToastContext';
import { AuthProvider } from '../../components/AuthContext';
import { CartProvider } from '../../context/CartContext';
import { saleHeadTitle, saleMetaDescription, saleRevalidateSeconds } from '../seo/salePage';

(globalThis as any).React = React; // some components rely on Next's automatic JSX runtime

const ID = 'cmqf14g6x00t9bo1nibst4yk8';
const sale = (over: object = {}) => ({
  id: ID, title: 'Estate Sale', description: 'Mid-century chairs, a piano and tools from three generations of one family.',
  city: 'Saint Louis', state: 'MO', zip: '63101', address: '12 Hidden Street', status: 'PUBLISHED', saleType: 'ESTATE',
  startDate: '2027-01-08T15:00:00.000Z', endDate: '2027-01-10T21:00:00.000Z', saleTimeZone: 'America/Chicago', datesAreDayOnly: false,
  photoUrls: ['https://example.org/a.jpg'], items: [{ title: 'Walnut chair', price: 40 }],
  organizer: { id: 'org1', businessName: 'Arch Estate Sales', isUnmanagedListing: true }, ...over,
});

/** Runs getStaticProps against a backend that answers these in turn ("down" = no answer), last one repeated. */
async function propsFor(answers: Array<'down' | { status: number; body: unknown }>) {
  const realFetch = globalThis.fetch;
  const warn = console.warn;
  console.warn = () => undefined;
  process.env.NEXT_PUBLIC_API_URL = 'http://backend.test/api';
  let asked = 0;
  globalThis.fetch = (async (url: string) => {
    if (!String(url).endsWith(`/sales/${ID}`)) return new Response('{}', { status: 200 });
    const answer = answers[Math.min(asked++, answers.length - 1)];
    if (answer === 'down') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
  try {
    return { result: (await getStaticProps({ params: { id: ID } } as any)) as any, asked };
  } finally {
    globalThis.fetch = realFetch;
    console.warn = warn;
  }
}

function render(props: any): { body: string; head: string } {
  let head: React.ReactElement[] = [];
  const h = React.createElement;
  const router: any = { query: { id: ID }, asPath: `/sales/${ID}`, pathname: '/sales/[id]', events: { on() {}, off() {}, emit() {} }, isReady: true, prefetch: async () => undefined };
  const client = new QueryClient();
  const body = renderToStaticMarkup(
    h(HeadManagerContext.Provider, { value: { updateHead: (e: any) => { head = e; }, mountedInstances: new Set() } as any },
      h(RouterContext.Provider, { value: router },
        h(QueryClientProvider, { client },
          h(ToastProvider, null, h(AuthProvider, null, h(CartProvider, null, h(SaleDetailPage as any, props)))))))
  );
  client.clear(); // its timers would keep the test running
  return { body, head: renderToStaticMarkup(h(React.Fragment, null, ...head)) };
}

test('the page as sent has its own heading, dates, place, description, items and links', async () => {
  const { result } = await propsFor([{ status: 200, body: sale() }]);
  const { body, head } = render(result.props);
  assert.match(body, /<h1[^>]*>Estate Sale<\/h1>/);
  for (const text of ['Jan 8 – Jan 10, 2027', 'Saint Louis, MO', 'Mid-century chairs', 'Walnut chair', 'href="/organizers/org1"', 'href="/city/st-louis-mo"']) {
    assert.ok(body.includes(text), text);
  }
  assert.equal((body + head).includes('Hidden Street'), false, 'the street address stays out');
  assert.ok(head.includes(`<link rel="canonical" href="https://finda.sale/sales/${ID}"/>`));
  assert.ok(head.includes('<title>Estate Sale in Saint Louis, MO (Jan 8 – Jan 10, 2027). FindA.Sale</title>'));
  assert.equal(/not found|doesn&#x27;t exist/i.test(body), false);
});

test('two sales with the same name are two different pages', async () => {
  const one = render((await propsFor([{ status: 200, body: sale({ description: null }) }])).result.props);
  const other = render((await propsFor([{ status: 200, body: sale({ description: null, city: 'Reno', state: 'NV' }) }])).result.props);
  assert.notEqual(one.body, other.body);
  assert.notEqual(one.head.match(/<title>.*?<\/title>/)?.[0], other.head.match(/<title>.*?<\/title>/)?.[0]);
  assert.notEqual(one.head.match(/name="description"[^>]*/)?.[0], other.head.match(/name="description"[^>]*/)?.[0]);
});

test('a backend that does not answer never becomes an empty page: one more try, then an error that nothing stores', async () => {
  const second = await propsFor(['down', { status: 200, body: sale() }]);
  assert.equal(second.result.props.initialData.title, 'Estate Sale');
  assert.equal(second.asked, 2);
  await assert.rejects(propsFor(['down']));
  await assert.rejects(propsFor([{ status: 503, body: {} }]));
});

test('a missing sale is still a 404 and is asked for once', async () => {
  const { result, asked } = await propsFor([{ status: 404, body: { message: 'Sale not found' } }]);
  assert.equal(result.notFound, true);
  assert.equal(asked, 1);
});

test('an early-access copy lasts until the sale opens to everyone', () => {
  assert.equal(saleRevalidateSeconds({ status: 'PUBLISHED' }), 604800);
  assert.equal(saleRevalidateSeconds({ status: 'ENDED' }), 2592000);
  assert.equal(saleRevalidateSeconds({ locked: true, minutesUntilUnlock: 90 }), 90 * 60 + 60);
  assert.equal(saleRevalidateSeconds({ locked: true }), 60);
});

test('title and description say which sale it is', () => {
  const base = { startDate: '2027-01-08', endDate: '2027-01-08', datesAreDayOnly: true };
  assert.equal(saleHeadTitle({ ...base, title: 'Reno Flea Market', city: 'Reno', state: 'NV' }), 'Reno Flea Market (Jan 8, 2027). FindA.Sale');
  assert.equal(saleHeadTitle({ title: 'Attic Finds', city: 'Reno', state: 'NV', isOngoing: true }), 'Attic Finds in Reno, NV. FindA.Sale');
  assert.equal(
    saleMetaDescription({ ...base, title: 'Estate Sale', city: 'Reno', state: 'NV', typeLabel: 'Estate Sale', organizer: { businessName: 'Arch' } }),
    'Estate Sale in Reno, NV, Jan 8, 2027, by Arch. See photos, dates and directions on FindA.Sale.'
  );
  const long = saleMetaDescription({ title: 'x', description: 'word '.repeat(200) });
  assert.ok(long.length <= 301 && long.endsWith('…'));
});

test('while /api/ is closed to crawlers, the sale page must not depend on it', () => {
  assert.match(readFileSync('public/robots.txt', 'utf8'), /^Disallow: \/api\/$/m);
});
