/**
 * A write refused with 429 got the toast "Rate limited. Please wait 60s before retrying.", also at a limit of a day. The toast
 * says what the server says, and a page that shows the refusal itself gets none. With the real api instance.
 * Run: tsx --test lib/__tests__/rateLimitToast.test.ts
 */
import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

const { JSDOM } = require('jsdom');
const g = globalThis as any;
const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://finda.sale/consign/tok' });
Object.assign(g, { window, document: window.document, sessionStorage: window.sessionStorage, localStorage: window.localStorage, CustomEvent: window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });

const loader = Module as any;
const load = loader._load;
loader._load = function (request: string, ...rest: unknown[]) {
  if (request === 'next/router') return { useRouter: () => ({ query: { token: 'tok' }, isReady: true }) };
  if (request === 'next/head') return { __esModule: true, default: () => null };
  return load.call(this, request, ...rest);
};
const fromHere = createRequire(path.join(__dirname, 'x.js'));
const React = g.React = fromHere('react');
const { createRoot } = fromHere('react-dom/client');
const { act } = fromHere('react-dom/test-utils');
const axios = fromHere('axios').default ?? fromHere('axios');
const api = fromHere('../api').default;
const portal = fromHere('../consignorPortalSquare');
const ConsignPage = fromHere('../../pages/consign/[token].tsx').default;
loader._load = load;

console.warn = console.error = () => {}; // api.ts and the form log each refusal
let toasts: string[] = [];
window.addEventListener('rateLimit429', (e: any) => toasts.push(e.detail.message));
const refuse = (data: unknown, headers = {}) => {
  api.defaults.adapter = async (config: any) => { throw Object.assign(new Error('429'), { config, response: { status: 429, data, headers, config } }); };
};
beforeEach(() => { toasts = []; window.document.cookie = 'csrf-token=t'; });
afterEach(() => { window.document.body.innerHTML = ''; });
after(() => window.close());

const DAILY = { message: 'Chat limit reached (20 per day). Please try again tomorrow.', remaining: 0 };

test('the toast is what the server says, and names a wait only when the server gave one', async () => {
  refuse(DAILY);
  await assert.rejects(api.post('/x', {}));
  refuse('Too many bid requests, please try again later.');
  await assert.rejects(api.post('/x', {}));
  refuse({});
  await assert.rejects(api.post('/x', {}));
  refuse({}, { 'retry-after': '900' });
  await assert.rejects(api.post('/x', {}));
  assert.deepEqual(toasts, [
    DAILY.message,
    'Too many bid requests, please try again later.',
    'That was a lot of requests in a short time. Please wait a little and try again.',
    'That was a lot of requests in a short time. Please wait 15 min and try again.',
  ]);
  await assert.rejects(api.get('/x'));
  assert.equal(toasts.length, 4, 'a read stays silent');
});

test('a call that shows the refusal itself gets no toast, and still gets the refusal', async () => {
  refuse(DAILY);
  await assert.rejects(api.post('/support/chat', { message: 'hi' }, { rateLimitToast: false }), (e: any) => e.response.data.message === DAILY.message);
  await assert.rejects(portal.disconnectPortalSquare('tok'));
  await assert.rejects(portal.resendPortalPayoutConfirmation('tok'));
  await assert.rejects(portal.requestPortalDataRemoval('tok'));
  assert.deepEqual(toasts, []);
});

for (const [kind, data] of [['a plain text', 'Too many requests submitted. Please try again later.'], ['an error text', { error: 'Too many requests submitted. Please try again later.' }]] as const) {
  test(`the consignor request form shows the limit when it comes as ${kind}, once`, async () => {
    axios.defaults.adapter = async (config: any) => ({ status: 200, data: { organizerBusinessName: 'Oak Street', acceptingRequests: true }, headers: {}, config, statusText: '' });
    refuse(data);
    const box = window.document.body.appendChild(window.document.createElement('div'));
    const root = createRoot(box);
    await act(async () => root.render(React.createElement(ConsignPage)));
    const type = (el: any, value: string) => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    const inputs = Array.from<any>(box.querySelectorAll('input'));
    await act(async () => { type(inputs[0], 'Dana'); type(inputs.find((i) => i.type === 'email'), 'dana@example.com'); });
    await act(async () => { box.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
    assert.match(box.textContent, /Too many requests submitted\. Please try again later\./);
    assert.doesNotMatch(box.textContent, /Something went wrong/);
    assert.deepEqual(toasts, []);
    await act(async () => root.unmount());
  });
}
