/**
 * Return requests on the pages (2026-12-30): sending one is confirmed and shown on the receipt, the button follows the server,
 * and the organizer answers on the Orders page. The rules themselves: packages/backend/src/__tests__/returnRequests.test.ts.
 * Run: tsx --test lib/__tests__/returnRequests.test.ts
 */
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const { JSDOM } = require('jsdom');
const g = globalThis as any;
const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://finda.sale/', pretendToBeVisual: true });
Object.assign(g, { window, document: window.document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true });

let calls: unknown[] = [];
let respond: (method: string, url: string) => unknown = () => ({});
const send = (method: string) => async (url: string, body?: unknown) => { calls.push([method, url, ...(body === undefined ? [] : [body])]); return { data: respond(method, url) }; };
const api = { get: send('get'), post: send('post'), patch: send('patch') };
const refuse = (status: number, data: object) => { throw Object.assign(new Error(`HTTP ${status}`), { response: { status, data } }); };
let toasts: string[] = [];
const replaced: [RegExp, object][] = [
  [/\/lib\/api\.ts$/, { default: api }],
  [/\/ToastContext\.tsx$/, { useToast: () => ({ showToast: (text: string) => toasts.push(text) }) }],
  [/\/AuthContext\.tsx$/, { useAuth: () => ({ user: { id: 'u', email: 'u@example.com' } }) }],
  [/\/next\/link\.js$/, { default: ({ children, ...p }: any) => g.React.createElement('a', p, children) }],
];
const loader = Module as any;
const load = loader._load;
loader._load = function (request: string, parent: any, isMain: boolean) {
  let file = request;
  try { file = loader._resolveFilename(request, parent, isMain); } catch { /* load says so */ }
  const [, instead] = replaced.find(([name]) => name.test(file.replace(/\\/g, '/'))) ?? [];
  return instead ? { __esModule: true, ...instead } : load.call(this, request, parent, isMain);
};
const fromHere = createRequire(path.join(__dirname, 'x.js'));
const React = g.React = fromHere('react');
const { createRoot } = fromHere('react-dom/client');
const { act } = fromHere('react-dom/test-utils');
const { QueryClient, QueryClientProvider } = fromHere('@tanstack/react-query');
const ReceiptCard = fromHere('../../components/ReceiptCard.tsx').default;
const OrganizerReturnRequests = fromHere('../../components/OrganizerReturnRequests.tsx').default;
loader._load = load;

let shut = async () => {};
async function show(element: unknown) {
  const box = window.document.body.appendChild(window.document.createElement('div'));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  const refreshed: string[] = [];
  const invalidate = client.invalidateQueries.bind(client);
  client.invalidateQueries = (f: any) => { refreshed.push(f.queryKey[0]); return invalidate(f); };
  const root = createRoot(box);
  const render = (el: unknown) => act(async () => { root.render(React.createElement(QueryClientProvider, { client }, el)); });
  await render(element);
  await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  shut = async () => { await act(async () => root.unmount()); client.clear(); box.remove(); };
  const button = (name: string) => Array.from<any>(box.querySelectorAll('button')).find((b) => b.textContent.trim() === name);
  return { box, refreshed, render, button, click: (name: string) => act(async () => { button(name).click(); await new Promise((r) => setTimeout(r, 5)); }) };
}
afterEach(async () => { await shut(); shut = async () => {}; calls = []; toasts = []; });
after(() => window.close());

const item = (over = {}) => ({ itemTitle: 'Brass lamp', price: 20, purchaseId: 'p1', canRequestReturn: true, returnDeadline: '2027-01-02T20:00:00Z', returnRefusal: null, returnRequest: null, ...over });
const receipt = (...items: object[]) => ({
  id: 'p1', issuedAt: '2026-12-30T12:00:00Z', total: 20, items,
  purchase: { id: 'p1', amount: 20, createdAt: '2026-12-30T12:00:00Z', sale: { id: 's', title: 'Oak Street sale', organizer: { id: 'o', businessName: 'Oak Street Estates' } }, item: { id: 'i', title: 'Brass lamp' } },
});
const card = (...items: object[]) => React.createElement(ReceiptCard, { receipt: receipt(...items) });
async function sendReason(page: any, reason = 'It wobbles') {
  await act(async () => {
    const box = page.box.querySelector('textarea');
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(box, reason);
    box.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => { page.box.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await new Promise((r) => setTimeout(r, 5)); });
}

test('a sent request is confirmed, the lists are refreshed and its state takes the place of the button', async () => {
  respond = () => ({ returnRequest: { id: 1, status: 'PENDING', requestedAt: '2026-12-30T12:00:00Z' } });
  const page = await show(card(item()));
  assert.match(page.box.textContent, /You can ask until Jan 2, 2027/);
  await page.click('Request Return');
  const submit = page.button('Submit Return');
  assert.equal(submit.getAttribute('style'), null);
  assert.match(submit.className, /\bbg-green-700 text-white\b/); // #15803d with white: 5.02
  await sendReason(page);
  assert.deepEqual(calls, [['post', '/returns/request', { purchaseId: 'p1', reason: 'It wobbles' }]]);
  assert.match(page.box.querySelector('[role="status"]').textContent, /Oak Street Estates has your request to return Brass lamp/);
  assert.deepEqual(page.refreshed, ['my-receipts', 'my-returns']);
  await page.click('Done');
  assert.equal(page.button('Request Return'), undefined);
  assert.match(page.box.textContent, /Return requested/);
  await page.render(card(item({ canRequestReturn: false, returnRequest: { id: 1, status: 'APPROVED', requestedAt: '2026-12-30T12:00:00Z' } })));
  assert.match(page.box.textContent, /Return approved/, 'the answer shows without a reload');
});

test('after a reload the state comes from the server', async () => {
  const request = (status: string) => ({ id: 1, status, requestedAt: '2026-12-30T12:00:00Z' });
  const waiting = await show(card(item({ canRequestReturn: false, returnRefusal: { code: 'RETURN_ALREADY_REQUESTED', message: 'You have already asked' }, returnRequest: request('PENDING') })));
  assert.match(waiting.box.textContent, /Return requested/);
  assert.doesNotMatch(waiting.box.textContent, /You have already asked/);
  assert.equal(waiting.button('Request Return'), undefined);
  await waiting.render(card(item({ returnRequest: request('DENIED') })));
  assert.match(waiting.box.textContent, /Return declined/);
  assert.ok(waiting.button('Request Return'), 'a declined one can be asked for again while the window is open');
});

test('no button when the server would refuse, but its reason', async () => {
  const page = await show(card(item({ canRequestReturn: false, returnRefusal: { code: 'RETURN_WINDOW_CLOSED', message: 'The return window for this purchase closed on December 3, 2026.' } })));
  assert.equal(page.button('Request Return'), undefined);
  assert.match(page.box.textContent, /closed on December 3, 2026/);
});

test('a refusal is told in the words of the server, and the receipt is loaded again', async () => {
  respond = () => refuse(409, { code: 'RETURN_ALREADY_REQUESTED', message: 'You have already asked to return this purchase. The seller has your request.' });
  const page = await show(card(item()));
  await page.click('Request Return');
  await sendReason(page);
  assert.match(page.box.querySelector('[role="alert"]').textContent, /You have already asked to return this purchase/);
  assert.deepEqual(page.refreshed, ['my-receipts', 'my-returns']);
});

test('on a receipt with several items the shopper picks which one goes back', async () => {
  respond = () => ({ returnRequest: { id: 2, status: 'PENDING', requestedAt: '2026-12-30T12:00:00Z' } });
  const page = await show(card(item(), item({ purchaseId: 'p2', itemTitle: 'Oak chair' })));
  await page.click('Request Return');
  await act(async () => {
    const select = page.box.querySelector('#return-item');
    select.value = 'p2';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  await sendReason(page);
  assert.deepEqual(calls, [['post', '/returns/request', { purchaseId: 'p2', reason: 'It wobbles' }]]);
  await page.click('Done');
  assert.match(page.box.textContent, /Return requested: Oak chair/);
  assert.ok(page.button('Request Return'), 'the lamp can still go back');
});

const open = { id: 7, reason: 'It <b>wobbles</b>', status: 'PENDING', requestedAt: '2026-12-30T12:00:00Z', resolvedAt: null, itemTitle: 'Brass lamp', saleTitle: 'Oak Street sale', buyerName: 'Dana Shopper', price: 20, refunded: false, onPayouts: true };
const list = (rows: object[]) => ({ pendingCount: rows.filter((r: any) => r.status === 'PENDING').length, returnRequests: rows });

test('the organizer sees who wants to return what and why, and approves it without moving money', async () => {
  let rows: object[] = [open];
  respond = (method) => { if (method === 'patch') rows = [{ ...open, status: 'APPROVED', resolvedAt: '2026-12-30T13:00:00Z' }]; return list(rows); };
  const page = await show(React.createElement(OrganizerReturnRequests, { enabled: true }));
  for (const text of ['(1 waiting)', 'Brass lamp', '$20.00', 'Dana Shopper', 'It <b>wobbles</b>', 'Oak Street sale']) assert.ok(page.box.textContent.includes(text), text);
  await page.click('Approve');
  assert.match(page.box.textContent, /This does not refund them/);
  assert.equal(calls.length, 1, 'asked first');
  await page.click('Yes, approve');
  assert.deepEqual(calls[1], ['patch', '/returns/7/resolve', { status: 'APPROVED' }]);
  assert.deepEqual(toasts, ['Return approved. The shopper has been told.']);
  assert.match(page.box.textContent, /The money has not been sent back by this/);
  assert.equal(page.button('Approve'), undefined);
  assert.ok(Array.from<any>(page.box.querySelectorAll('a')).every((a) => a.getAttribute('href') === '/organizer/payouts'));
});

test('declining, an answer that was already given, and a list that does not load', async () => {
  respond = (method) => (method === 'patch' ? refuse(409, { message: 'This return request was already approved.' }) : list([open]));
  const page = await show(React.createElement(OrganizerReturnRequests, { enabled: true }));
  await page.click('Decline');
  await page.click('Cancel');
  assert.equal(calls.length, 1);
  await page.click('Decline');
  await page.click('Yes, decline');
  assert.deepEqual(calls[1], ['patch', '/returns/7/resolve', { status: 'DENIED' }]);
  assert.deepEqual(toasts, ['This return request was already approved.']);
  assert.equal(calls.length, 3, 'loaded again');
  await shut();
  respond = () => refuse(500, {});
  assert.match((await show(React.createElement(OrganizerReturnRequests, { enabled: true }))).box.textContent, /could not be loaded/);
});

const read = (file: string) => readFileSync(path.join(__dirname, '../..', file), 'utf8').replace(/\s+/g, ' ');

test('the list is on the Orders page, the dashboard counts what waits, and the notice opens the Returns tab', () => {
  assert.match(read('pages/organizer/orders.tsx'), /<OrganizerReturnRequests enabled=\{!!user\?\.id\} \/>/);
  assert.match(read('pages/organizer/dashboard.tsx'), /\+ \(returns\?\.pendingCount \?\? 0\)/);
  assert.match(read('pages/shopper/history.tsx'), /router\.query\.tab === 'returns'\) setTab\('returns'\)/);
});

test('every text about returns has the window the server uses', () => {
  const hours = /DEFAULT_RETURN_WINDOW_HOURS = (\d+);/.exec(read('../backend/src/services/returnService.ts'))![1];
  for (const file of ['pages/return-policy.tsx', 'pages/faq.tsx', 'pages/support.tsx', 'pages/organizer/settings.tsx', 'components/OrganizerReturnRequests.tsx']) {
    assert.match(read(file), new RegExp(`until ${hours} hours after (the|your) sale ends`), file);
  }
  assert.doesNotMatch(read('pages/organizer/settings.tsx'), /Return Window&quot; field/, 'there is no such field');
  assert.doesNotMatch(read('pages/sales/[id].tsx'), /Returns accepted within/);
});

test('saving a sale refreshes the lists its name is on', () => {
  const save = /const updateMutation = useMutation\(.*?onError:/.exec(read('pages/organizer/edit-sale/[id].tsx'))![0];
  const onSuccess = save.slice(save.indexOf('onSuccess:'));
  assert.match(onSuccess, /for \(const key of \['organizer-sales', 'organizer-sales-list'\]\) \{ queryClient\.invalidateQueries\(\{ queryKey: \[key\], refetchType: 'all' \}\); \}/);
  assert.ok(onSuccess.indexOf('organizer-sales') < onSuccess.indexOf('markdownError'), 'also when only the markdown setting failed');
  assert.match(read('pages/organizer/dashboard.tsx'), /queryKey: \['organizer-sales', user\?\.id\]/);
});
