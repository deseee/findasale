/**
 * The preview of a draft, for its owner only (pages/organizer/preview-sale/[id].tsx). The review step of create-sale promised
 * one, and a draft's page answered "not found".
 * Run: npm test   (node:test through tsx)
 */
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

const { JSDOM } = require('jsdom');
const g = globalThis as any;
const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://finda.sale/organizer/preview-sale/s1', pretendToBeVisual: true });
Object.assign(g, { window, document: window.document, localStorage: window.localStorage, sessionStorage: window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(g, 'navigator', { value: window.navigator, configurable: true });
for (const name of ['HTMLElement', 'Node', 'Element', 'Event', 'MutationObserver', 'getComputedStyle']) g[name] = window[name];
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
window.scrollTo = () => {};
g.IntersectionObserver = window.IntersectionObserver = g.ResizeObserver = window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

const SALE = {
  id: 's1', title: 'Attic clear-out', description: 'Tools', status: 'DRAFT', saleType: 'YARD', city: 'Paw Paw', state: 'MI', zip: '49079', address: '12 Oak St',
  startDate: '2099-05-01T13:00:00Z', endDate: '2099-05-01T20:00:00Z', saleTimeZone: 'America/Detroit', datesAreDayOnly: false,
  photoUrls: [], items: [], tags: [], isOngoing: false, organizerId: 'o1', addressGate: { visible: true }, locked: false,
  organizer: { id: 'o1', userId: 'me', businessName: 'Oak Sales', badges: [], avgRating: 0, reviewCount: 0, isClaimed: true },
};
let sale: any = SALE;
/** Who the server takes the browser for. The cookie runs out after a while, and a call that needs it renews it. */
let visitor: 'owner' | 'owner without a cookie' | 'somebody' | 'nobody' = 'owner';
let calls: string[] = [];
const refuse = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: {} } });
const api = {
  defaults: { baseURL: '/api' },
  get: async (url: string) => {
    calls.push(`GET ${url}`);
    if (url === '/users/me') {
      if (visitor === 'nobody') throw refuse(401);
      if (visitor === 'owner without a cookie') visitor = 'owner';
      return { data: {} };
    }
    if (url === '/sales/s1') {
      if (sale.status === 'DRAFT' && visitor !== 'owner') throw refuse(404);
      return { data: sale };
    }
    throw refuse(404); // the panels beside the sale: none has anything yet
  },
  post: async (url: string) => { calls.push(`POST ${url}`); return { data: {} }; },
  delete: async () => ({ data: {} }),
};

let user: any = { id: 'me', roles: ['USER', 'ORGANIZER'] };
let went: string[] = [];
const router = {
  isReady: true, query: { id: 's1' }, pathname: '/organizer/preview-sale/[id]', asPath: '/organizer/preview-sale/s1',
  push: async (to: string) => { went.push(to); return true; }, replace: async (to: string) => { went.push(to); return true; }, prefetch: async () => undefined, events: { on() {}, off() {}, emit() {} },
};
const nothing = () => null;
const replaced: [RegExp, object][] = [
  [/\/lib\/api\.ts$/, { default: api }],
  [/\/components\/AuthContext\.tsx$/, { useAuth: () => ({ user, isLoading: false }) }],
  [/\/components\/ToastContext\.tsx$/, { useToast: () => ({ showToast() {} }) }],
  [/\/next-auth\/react\/index\.js$/, { useSession: () => ({ data: null, status: 'unauthenticated' }), signIn() {} }],
  [/\/next\/router\.js$/, { useRouter: () => router }],
  [/\/next\/image\.js$/, { default: nothing }],
  [/\/next\/head\.js$/, { default: nothing }],
  [/\/next\/dynamic\.js$/, { default: () => nothing }],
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
const { renderToString } = fromHere('react-dom/server');
const { act } = fromHere('react-dom/test-utils');
const { QueryClient, QueryClientProvider } = fromHere('@tanstack/react-query');
const { CartProvider } = fromHere('../../context/CartContext.tsx');
const Preview = fromHere('../../pages/organizer/preview-sale/[id].tsx');
loader._load = load;

const queries = () => new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
const page = (client: any) => React.createElement(QueryClientProvider, { client }, React.createElement(CartProvider, null, React.createElement(Preview.default)));
let shut = async () => {};
async function open() {
  const client = queries();
  const box = window.document.body.appendChild(window.document.createElement('div'));
  const root = createRoot(box);
  shut = async () => { await act(async () => root.unmount()); client.clear(); box.remove(); };
  await act(async () => root.render(page(client)));
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
  return box.textContent as string;
}
after(() => window.close()); // its timers would keep the test running
afterEach(async () => {
  await shut();
  shut = async () => {};
  sale = SALE;
  visitor = 'owner';
  user = { id: 'me', roles: ['USER', 'ORGANIZER'] };
  calls = [];
  went = [];
});

test('the owner sees the draft as its page will be, and is told what this is', async () => {
  const text = await open();
  assert.match(text, /Preview of your draft\. Only you can see this/);
  assert.match(text, /Attic clear-out/);
  assert.deepEqual(went, []);
});

test('it is there too when the sign-in cookie has run out', async () => {
  visitor = 'owner without a cookie';
  assert.match(await open(), /Attic clear-out/);
});

test('looking at your own draft is no visit', async () => {
  await open();
  assert.deepEqual(calls.filter((c) => /^POST .*(track-visit|\/visit|ripples)$/.test(c)), []);
});

test('anybody else hears that there is no such sale', async () => {
  visitor = 'somebody';
  const text = await open();
  assert.match(text, /Sale not found/);
  assert.doesNotMatch(text, /Attic|Oak|draft/);
});

test('without an account you go to the login page', async () => {
  visitor = 'nobody';
  user = null;
  const text = await open();
  assert.deepEqual(went, ['/login?redirect=%2Forganizer%2Fpreview-sale%2Fs1']);
  assert.doesNotMatch(text, /Attic|Oak/);
});

test('once it is live it goes to its own page', async () => {
  sale = { ...SALE, status: 'PUBLISHED' };
  await open();
  assert.deepEqual(went, ['/sales/s1']);
});

test('nothing of the sale can end up in a page that is kept for everyone', () => {
  // No getStaticProps or getServerSideProps: the server sends the same empty page for every id, and asks nothing.
  assert.deepEqual(Object.keys(Preview).filter((name) => name !== '__esModule'), ['default']);
  const client = queries();
  const html = renderToString(page(client));
  client.clear();
  assert.doesNotMatch(html, /Attic|Oak|Paw Paw/);
  assert.deepEqual(calls, []);
});
