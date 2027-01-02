/**
 * The sale page in a browser that can't reach /api/, which is how a search engine renders it (public/robots.txt closes /api/). It
 * used to end on "Sale not found" for every sale. Now what the server sent stays, and only a real 404 says "not found".
 * Run: npm test   (node:test through tsx)
 */
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';

const { JSDOM } = require('jsdom');
const g = globalThis as any;
const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://finda.sale/sales/cmqf14g6x00t9bo1nibst4yk8', pretendToBeVisual: true });
Object.assign(g, { window, document: window.document, localStorage: window.localStorage, sessionStorage: window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(g, 'navigator', { value: window.navigator, configurable: true });
for (const name of ['HTMLElement', 'Node', 'Element', 'Event', 'MutationObserver', 'getComputedStyle']) g[name] = window[name];
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
g.IntersectionObserver = g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

const React = require('react');
g.React = React;
const { act } = React;
const { createRoot } = require('react-dom/client');
const { QueryClient, QueryClientProvider } = require('@tanstack/react-query');
const { RouterContext } = require('next/dist/shared/lib/router-context.shared-runtime');
const api = require('../api').default;
const { ToastProvider } = require('../../components/ToastContext');
const { AuthProvider } = require('../../components/AuthContext');
const { CartProvider } = require('../../context/CartContext');
const SaleDetailPage = require('../../pages/sales/[id]').default;

const ID = 'cmqf14g6x00t9bo1nibst4yk8';
const initialData = {
  id: ID, title: 'Attic and Workshop', typeLabel: 'Estate Sale', description: 'Tools of three generations.', address: '', city: 'Reno', state: 'NV', zip: '',
  startDate: '2027-01-08T18:00:00.000Z', endDate: '2027-01-09T18:00:00.000Z', status: 'PUBLISHED', photoUrls: [], organizerId: 'o1', organizer: { businessName: 'Arch' }, isClaimed: false, items: [],
};
const props = { ogData: { id: ID, title: initialData.title, description: null, city: 'Reno', state: 'NV', startDate: initialData.startDate, photoUrl: null, itemCount: 0 }, initialData, eventSeriesData: null, noindex: false, unavailableAfter: null };

/** Mounts the page while every /api/ call fails like this, waits out the retries, and returns what is on screen. */
async function shown(error: any): Promise<string> {
  mock.method(console, 'error', () => undefined);
  api.defaults.adapter = async () => { throw error; };
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const client = new QueryClient();
  const router = { query: { id: ID }, asPath: `/sales/${ID}`, pathname: '/sales/[id]', events: { on() {}, off() {}, emit() {} }, isReady: true, prefetch: async () => undefined };
  const box = window.document.body.appendChild(window.document.createElement('div'));
  const root = createRoot(box);
  const h = React.createElement;
  await act(async () => {
    root.render(h(RouterContext.Provider, { value: router }, h(QueryClientProvider, { client }, h(ToastProvider, null, h(AuthProvider, null, h(CartProvider, null, h(SaleDetailPage, props)))))));
  });
  for (let i = 0; i < 30; i++) {
    await act(async () => { mock.timers.tick(1000); for (let n = 0; n < 5; n++) await new Promise((r) => setImmediate(r)); });
  }
  const text = box.textContent as string;
  await act(async () => root.unmount());
  client.clear();
  mock.timers.reset();
  mock.restoreAll();
  return text;
}

test('no answer from /api/: the sale stays on the page', async () => {
  const text = await shown(Object.assign(new Error('Network Error'), { isAxiosError: true, config: {}, code: 'ERR_NETWORK' }));
  for (const part of ['Attic and Workshop', 'Tools of three generations.', 'Reno, NV', 'live details did not load']) assert.ok(text.includes(part), part);
  assert.equal(/not found/i.test(text), false);
});

test('a sale deleted since: not found', async () => {
  const text = await shown(Object.assign(new Error('404'), { isAxiosError: true, config: {}, response: { status: 404, data: {}, headers: {}, config: {} } }));
  assert.ok(text.includes('Sale not found'));
  assert.equal(text.includes('Tools of three generations.'), false);
});
