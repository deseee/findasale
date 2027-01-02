/**
 * Two pages mounted as they are (2026-12-30): the Earnings Breakdown shows whole names and figures and refunds the row whose
 * button was pressed, and Share Your Haul finds the shopper's purchases, less what was given back.
 * Run: tsx --test lib/__tests__/payoutsAndHaul.test.ts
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
let answers: Record<string, unknown> = {};
const send = (method: string) => async (url: string, body?: unknown) => {
  calls.push([method, url, ...(body === undefined ? [] : [body])]);
  const key = (body as any)?.params ? `${url} ${JSON.stringify((body as any).params)}` : url;
  if (answers[key] instanceof Error) throw answers[key];
  return { data: answers[key] ?? {} };
};
const nothing = () => null;
const user = { id: 'u', roles: ['USER', 'ORGANIZER'] };
const styles = new Proxy({}, { get: (_t, name) => (name === '__esModule' ? false : name) });
const replaced: [RegExp, object][] = [
  [/\/lib\/api(\.ts)?$/, { default: { get: send('get'), post: send('post') } }],
  [/\/ToastContext(\.tsx)?$/, { useToast: () => ({ showToast: nothing }) }],
  [/\/AuthContext(\.tsx)?$/, { useAuth: () => ({ user, isLoading: false }) }],
  [/\/useRedirect(\.ts)?$/, { useRedirectWhen: nothing }],
  [/\/useFeedbackSurvey(\.tsx?)?$/, { useFeedbackSurvey: () => ({ showSurvey: nothing }) }],
  [/payouts\.module\.css$/, { default: styles }],
  [/next\/(dist\/client\/)?router(\.js)?$/, { useRouter: () => ({ push: nothing }) }],
  [/next\/(dist\/shared\/lib\/)?head(\.js)?$/, { default: nothing }],
  [/next\/(dist\/client\/)?link(\.js)?$/, { default: ({ children, ...p }: any) => g.React.createElement('a', p, children) }],
];
const loader = Module as any;
const load = loader._load;
loader._load = function (request: string, parent: any, isMain: boolean) {
  const [, instead] = replaced.find(([name]) => name.test(request)) ?? [];
  return instead ? { __esModule: true, ...instead } : load.call(this, request, parent, isMain);
};
const fromHere = createRequire(path.join(__dirname, 'x.js'));
const React = g.React = fromHere('react');
const { createRoot } = fromHere('react-dom/client');
const { act } = fromHere('react-dom/test-utils');
const { QueryClient, QueryClientProvider } = fromHere('@tanstack/react-query');
const Payouts = fromHere('../../pages/organizer/payouts.tsx').default;
const Orders = fromHere('../../pages/organizer/orders.tsx').default;
const ShareHaul = fromHere('../../pages/shopper/haul-posts/create.tsx').default;
loader._load = load;

let shut = async () => {};
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
async function show(page: unknown) {
  const box = window.document.body.appendChild(window.document.createElement('div'));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { gcTime: 0 } } });
  const root = createRoot(box);
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client }, React.createElement(page))); });
  await settle();
  shut = async () => { await act(async () => root.unmount()); client.clear(); box.remove(); };
  return box;
}
const press = async (button: any) => { await act(async () => { button.click(); }); await settle(); };
afterEach(async () => { await shut(); shut = async () => {}; calls = []; answers = {}; });
after(() => window.close());

const LONG = 'Mid-century walnut credenza with sliding tambour doors and original brass pulls';
const earned = (over: object) => ({ purchaseId: 'p1', itemTitle: 'Mug', saleTitle: 'Oak Street sale', purchaseDate: '2026-12-01T12:00:00Z', salePrice: 1, platformFee: 0.75, netPayout: 0.25, processor: 'SQUARE', ...over });

test('Earnings Breakdown: whole names and figures in named columns, nothing that lies over them, and a Refund per item', async () => {
  answers['/stripe/earnings'] = {
    items: [earned({ purchaseId: 'p1', itemTitle: LONG, salePrice: 12480.5, platformFee: 1185.65, netPayout: 11294.85 }), earned({ purchaseId: 'p2', shippingZip: '49079', shippingCity: 'Paw Paw' })],
    totals: { grossRevenue: 12481.5, totalPlatformFees: 1186.4, totalNetPayout: 11295.1 }, count: 2, note: '',
  };
  answers['/stripe/refunds'] = { items: [], count: 0 };
  const box = await show(Payouts);
  const table = box.querySelector('table[aria-label="Earnings by item"]');
  assert.deepEqual(Array.from<any>(table.querySelectorAll('[role="columnheader"]')).map((h) => h.textContent), ['Item', 'Sale', 'Date', 'Price', 'Platform fee', 'Net', 'Action']);
  const [first, second, shipping] = Array.from<any>(table.querySelectorAll('tbody [role="row"]'));
  const cells = Array.from<any>(first.querySelectorAll('[role="cell"]'));
  assert.deepEqual(cells.map((c) => c.textContent), [LONG, 'Oak Street sale', new Date('2026-12-01T12:00:00Z').toLocaleDateString(), '$12480.50', '−$1185.65', '$11294.85', 'Refund']);
  assert.deepEqual(cells.map((c) => c.getAttribute('data-label')), [null, null, null, 'Price', 'Platform fee', 'Net', null]);
  assert.match(shipping.textContent, /Ship to: Paw Paw 49079.*Manage shipping/);
  for (const el of [table, ...table.querySelectorAll('*')]) assert.doesNotMatch(el.className, /\bsticky\b|\btruncate\b|\bhidden\b|max-w-/, el.outerHTML.slice(0, 120));
  for (const el of table.querySelectorAll('button, a')) assert.match(el.className, /min-h-\[44px\]/);

  await press(second.querySelector('button'));
  assert.match(box.textContent, /Refund \$1\.00 for Mug \(Oak Street sale\)\?/);
  await press(Array.from<any>(box.querySelectorAll('button')).filter((b) => b.textContent === 'Refund').pop());
  assert.ok(calls.some((c) => JSON.stringify(c) === JSON.stringify(['post', '/stripe/refund/p2'])));
});

const sold = (count: number, from = 0, over: object = {}) => Array.from({ length: count }, (_, i) =>
  earned({ purchaseId: `p${from + i}`, itemTitle: `Item ${from + i}`, purchaseDate: new Date(Date.UTC(2026, 11, 1) - (from + i) * 3600000).toISOString(), ...over }));
const buttonOf = (box: any, name: string) => Array.from<any>(box.querySelectorAll('button')).find((b) => b.textContent === name);
const OLDER = '/stripe/earnings {"before":"c1"}';

test('Payouts: older sales come with a button, each once, with their Refund button and in the totals', async () => {
  const approved = { ...sold(1, 150)[0], salePrice: 5, platformFee: 1, netPayout: 4 };
  answers['/stripe/earnings'] = { items: [...sold(100), approved], count: 101, nextBefore: 'c1' };
  answers['/stripe/refunds'] = { items: [], count: 0 };
  const box = await show(Payouts);
  const names = () => Array.from<any>(box.querySelectorAll('table[aria-label="Earnings by item"] tbody [role="row"] > :first-child')).map((c) => c.textContent);
  assert.match(box.textContent, /\$105\.00Gross Revenue.*Your latest 101 sales.*The totals above are of these/);

  answers[OLDER] = new Error('500');
  await press(buttonOf(box, 'Show older sales'));
  assert.match(box.querySelector('[role="alert"]').textContent, /older sales could not be loaded/);
  assert.equal(names().length, 101, 'the ones that were there stay');
  assert.doesNotMatch(box.textContent, /went wrong loading your payout data/);

  answers[OLDER] = { items: [...sold(50, 100), approved, ...sold(20, 151)], nextBefore: null };
  await press(buttonOf(box, 'Show older sales'));
  assert.deepEqual(names(), Array.from({ length: 171 }, (_, i) => `Item ${i}`));
  assert.match(box.textContent, /\$175\.00Gross Revenue-\$128\.50Platform Fees.*\$46\.50Est\. Net Payout/);
  assert.equal(buttonOf(box, 'Show older sales'), undefined);
  await press(box.querySelector('[aria-label="Refund Item 170"]'));
  assert.match(box.textContent, /Refund \$1\.00 for Item 170 \(Oak Street sale\)\?/);
});

test('Orders: an old order that still has to go out is found, with its buttons', async () => {
  answers['/stripe/earnings'] = { items: sold(100), count: 100, nextBefore: 'c1' };
  answers['/returns/organizer'] = { pendingCount: 0, returnRequests: [] };
  answers[OLDER] = { items: sold(1, 100, { deliveryMethod: 'SHIP', shippingZip: '49079' }), nextBefore: null };
  const box = await show(Orders);
  assert.match(box.textContent, /None of your latest 100 sales needs action/);
  await press(buttonOf(box, 'Show older sales'));
  assert.match(box.textContent, /Item 100/);
  assert.ok(buttonOf(box, 'Buy Shipping Label'));
  await press(box.querySelector('[aria-label="Refund Item 100"]'));
  assert.match(box.querySelector('[role="dialog"]').textContent, /for Item 100/);
});

test('Refund History: every column on every screen, and nothing that keeps a row wide', async () => {
  answers['/stripe/earnings'] = { items: [], count: 0 };
  answers['/stripe/refunds'] = { count: 1, items: [{ purchaseId: 'r1', itemTitle: LONG, saleTitle: 'Oak Street sale', originalAmount: 1476.12, refundedAmount: 1476.12, refundedAt: '2026-12-20T12:00:00Z', refundInitiatedBy: 'organizer', cnpSurchargeRefundedAmount: 51.82 }] };
  const box = await show(Payouts);
  const table = box.querySelector('table[aria-label="Refunds"]');
  assert.deepEqual(Array.from<any>(table.querySelectorAll('[role="columnheader"]')).map((h) => h.textContent), ['Item', 'Sale', 'Original amount', 'Refunded amount', 'Date', 'Initiated by']);
  const cells = Array.from<any>(table.querySelectorAll('[role="cell"]'));
  assert.deepEqual(cells.map((c) => [c.textContent, c.getAttribute('data-label')]), [
    [LONG, null], ['Oak Street sale', null], ['$1476.12', 'Original amount'], ['$1476.12+ $51.82 Card-not-present fee', 'Refunded amount'],
    [new Date('2026-12-20T12:00:00Z').toLocaleDateString(), 'Date'], ['organizer', 'Initiated by'],
  ]);
  for (const el of [table, ...table.querySelectorAll('*')]) assert.doesNotMatch(el.className, /\bhidden\b|\btruncate\b|whitespace-nowrap|min-w-/, el.outerHTML.slice(0, 120));
  assert.match(cells[3].querySelector('span').className, /whitespace-normal/);
  const css = readFileSync(path.join(__dirname, '../../styles/payouts.module.css'), 'utf8').replace(/\s+/g, ' ');
  assert.match(css, /\.refund \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); grid-template-areas: 'name name' 'sale sale' 'price net' 'date by'; \}/);
  assert.ok(css.indexOf('.refund {') > css.indexOf('.item {'), 'after the areas it replaces');
});

test('the columns come only where there is room for them, whatever the screen, and names wrap', () => {
  const css = readFileSync(path.join(__dirname, '../../styles/payouts.module.css'), 'utf8').replace(/\s+/g, ' ');
  assert.match(css, /\.box \{ container-type: inline-size; \}/);
  const [blocks, columns] = css.split('@container (min-width: 46rem) {');
  assert.match(blocks, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\); grid-template-areas: 'name name name' 'sale sale action' 'date date action' 'price fee net';/);
  assert.match(blocks, /\.name, \.sale, \.figure \{ overflow-wrap: anywhere; \}/);
  assert.match(blocks, /\.figure::before \{ content: attr\(data-label\);/);
  assert.match(columns, /\.item, \.note \{ display: table-row; \}/);
  assert.doesNotMatch(css, /sticky|@media|text-overflow/);
});

const bought = (over: object) => ({ itemId: 'i1', itemTitle: 'Brass lamp', price: 20, purchaseId: 'p1', refunded: false, ...over });
const type = async (box: any, text: string) => {
  await act(async () => {
    const input = box.querySelector('#itemSearch');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await settle();
};
const found = (box: any) => Array.from<any>(box.querySelectorAll('ul button')).map((b) => b.textContent);

test('Share Your Haul finds purchases on every receipt, less what was refunded, and links them by name', async () => {
  answers['/receipts/my-receipts'] = { receipts: [
    { id: 'r1', items: [bought({}), bought({ itemId: 'i2', itemTitle: 'Floor LAMP' }), bought({ itemId: 'i3', itemTitle: 'Lamp shade', refunded: true })] },
    { id: 'r2', items: [bought({}), bought({ itemId: null, itemTitle: 'Lamp money' }), bought({ itemId: 'i4', itemTitle: 'Oak chair' })] },
  ] };
  const box = await show(ShareHaul);
  await type(box, 'lam');
  assert.deepEqual(found(box), ['Brass lamp', 'Floor LAMP']);
  await type(box, 'chair');
  assert.deepEqual(found(box), ['Oak chair']);
  assert.deepEqual(calls, [['get', '/receipts/my-receipts']], 'loaded once');
  await press(box.querySelector('ul button'));
  assert.match(box.textContent, /Linked items:Oak chair/);
  await press(box.querySelector('[aria-label="Remove Oak chair"]'));
  assert.doesNotMatch(box.textContent, /Linked items/);
  await type(box, 'sofa');
  assert.match(box.textContent, /No items found in your purchases/);
});

test('Share Your Haul says so when the purchases do not load', async () => {
  answers['/receipts/my-receipts'] = new Error('500');
  const box = await show(ShareHaul);
  await type(box, 'lamp');
  assert.match(box.textContent, /could not be loaded/);
});
