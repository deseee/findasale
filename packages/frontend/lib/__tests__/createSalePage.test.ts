/**
 * The real create-sale page, in tabs of one browser against a small copy of the sales API: what happens to a sale once it is
 * live. The page saves its form every 30 seconds, also on the "is live" screen. That brought the finished form back as the
 * draft of the next sale, and publishing the next one replaced the name, address and dates of the live sale. A second tab with
 * the same draft did the same.
 * And what is typed or uploaded is still there when the page is loaded again, or left by a link, before the 30 seconds are over.
 * Run: npm test   (node:test through tsx)
 */
import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { contrast, over, rgb } from './fixtures/contrast';

const { JSDOM } = require('jsdom');
const g = globalThis as any;

// ── a browser window ──

class Store {
  items = new Map<string, string>();
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, String(value)); }
  removeItem(key: string) { this.items.delete(key); }
}
let localStorage = new Store(); // of the browser
let sessionStorage = new Store(); // of the tab in front

const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://finda.sale/organizer/create-sale', pretendToBeVisual: true });
Object.assign(g, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(g, 'navigator', { value: window.navigator, configurable: true });
for (const name of ['HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLIFrameElement', 'Node', 'Element', 'Event', 'MouseEvent', 'MutationObserver', 'getComputedStyle']) g[name] = window[name];
Object.defineProperty(window, 'localStorage', { configurable: true, get: () => localStorage });
Object.defineProperty(window, 'sessionStorage', { configurable: true, get: () => sessionStorage });
let scrolledTo: number[] | null = null;
window.scrollTo = (...to: number[]) => { scrolledTo = to; };
let broughtIntoView: any[] = [];
window.HTMLElement.prototype.scrollIntoView = function () { broughtIntoView.push(this); };
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
// A picture is uploaded as it is when it can't be read.
window.Image = class { onerror?: () => void; set src(_: string) { queueMicrotask(() => this.onerror?.()); } };
g.IntersectionObserver = g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

// ── the server ──

interface Sale { id: string; status: string; [field: string]: unknown }
let sales: Sale[] = [];
/** The key each one was made with. */
const keys = new Map<string, string>();
let calls: string[] = [];
let firstSaleIsFree = false;
/** Makes one call fail, before or after the server did its work. */
let failure: { on: RegExp; when: 'before' | 'after'; status?: number; data?: object } | null = null;
/** Happens on the server right after a GET was answered. */
let afterLook: (() => void) | null = null;
/** The sign-in cookie, which is gone after a while. A call that needs it gets a new one first (lib/api.ts), as long as the session lives. */
let signedIn: 'yes' | 'cookie ran out' | 'session ended' = 'yes';

/** What the address search answers. */
let suggested: object[] = [];

/** Uploads wait for this. */
let uploading: Promise<void> | null = null;
let uploaded = 0;

const refuse = (status: number, data: object = {}) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data } });
async function serve(method: string, url: string, body: any) {
  const [, id, action] = /^\/sales(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(url) ?? [];
  if (url === '/upload/sale-photos') {
    await uploading;
    return { urls: [`photo-${++uploaded}`] };
  }
  if (url === '/geocode/autocomplete') return suggested;
  if (!url.startsWith('/sales')) return [];
  if (method === 'POST' && !id) {
    // The same key gives the same draft (packages/backend/src/utils/saleCreateKey.ts and its test).
    const { idempotencyKey, ...fields } = body;
    const made = idempotencyKey && sales.find((s) => keys.get(s.id) === idempotencyKey && s.status === 'DRAFT');
    if (made) return { ...made, isFirstSaleFreePro: firstSaleIsFree, replay: true };
    const sale = { ...fields, id: `s${sales.length + 1}`, status: 'DRAFT' };
    sales.push(sale);
    keys.set(sale.id, idempotencyKey);
    return { ...sale, isFirstSaleFreePro: firstSaleIsFree };
  }
  const sale = sales.find((s) => s.id === id);
  if (!sale || (signedIn !== 'yes' && sale.status !== 'PUBLISHED')) throw refuse(404); // to a visitor a draft isn't there
  if (action === 'status') sale.status = body.status;
  else if (method === 'PUT') {
    const { onlyIfDraft, ...fields } = body;
    if (onlyIfDraft && sale.status !== 'DRAFT') throw refuse(409, { code: 'SALE_NOT_DRAFT' });
    Object.assign(sale, fields);
  }
  return { ...sale };
}
const call = (method: string) => async (url: string, body?: any) => {
  calls.push(`${method} ${url}`);
  const fails = failure?.on.test(`${method} ${url}`) ? failure : null;
  if (fails?.when === 'before') throw fails.status ? refuse(fails.status, fails.data) : new Error('Network Error');
  // Anybody may look at a sale. That goes through without the cookie, so nothing renews it.
  if (signedIn !== 'yes' && !(method === 'GET' && /^\/sales\/[^/]+$/.test(url))) {
    if (signedIn === 'session ended') throw refuse(401);
    signedIn = 'yes';
  }
  const data = await serve(method, url, body && JSON.parse(JSON.stringify(body)));
  if (fails) throw new Error('Network Error');
  if (method === 'GET') { afterLook?.(); afterLook = null; }
  return { status: 200, data };
};
const api = { get: (url: string) => call('GET')(url), put: call('PUT'), post: call('POST'), patch: call('PATCH'), delete: call('DELETE') };

// ── the page, with everything around it that isn't about the sale replaced ──

const ME = { id: 'me', email: 'me@example.com', roles: ['USER', 'ORGANIZER'], emailVerified: true };
let user = ME;
let pushes: string[] = [];
const router = { isReady: true, query: {}, pathname: '/', asPath: '/', push: async (to: string) => { pushes.push(to); return true; }, replace: async () => true, prefetch: async () => undefined, events: { on() {}, off() {} } };
let said: string[] = [];
const toasts = { showToast: (text: string) => { said.push(text); } };
const canAccess = () => true;
const replaced: [RegExp, object][] = [
  [/\/lib\/api\.ts$/, { default: api }],
  [/\/components\/AuthContext\.tsx$/, { useAuth: () => ({ user, isLoading: false }) }],
  [/\/components\/ToastContext\.tsx$/, { useToast: () => toasts }],
  [/\/hooks\/useOrganizerTier\.tsx?$/, { useOrganizerTier: () => ({ canAccess, tier: 'TEAMS', tierKnown: true }) }],
  [/\/next\/router\.js$/, { useRouter: () => router }],
  [/\/next\/head\.js$/, { default: () => null }],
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
const React = g.React = fromHere('react'); // the .tsx files get the classic JSX transform here
const { createRoot } = fromHere('react-dom/client');
const { act } = fromHere('react-dom/test-utils');

mock.timers.enable({ apis: ['setInterval'] }); // before the page is loaded: only the autosave uses it
const CreateSalePage = fromHere('../../pages/organizer/create-sale.tsx').default;
loader._load = load;

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((done) => setTimeout(done, 2)); };
const TYPES = { YARD: /^Yard/, ESTATE: /^Estate Sale$/ };

/** A tab of the browser with create-sale open. */
class Tab {
  session = new Store();
  root: any;
  box: any;
  async do(run: () => unknown) {
    sessionStorage = this.session;
    await act(async () => { await run(); await settle(); });
  }
  async open() {
    this.box = window.document.body.appendChild(window.document.createElement('div'));
    this.root = createRoot(this.box);
    open.add(this);
    await this.do(() => this.root.render(React.createElement(CreateSalePage)));
    return this;
  }
  /** To another page of the site, by a link: this one is taken off the screen, and pagehide never comes. */
  async byLink() {
    await this.do(() => this.root.unmount());
    this.box.remove();
    open.delete(this);
    return this;
  }
  /** The tab is gone, or loaded again. The browser doesn't take the page apart then, so what that would store doesn't count. */
  async close() {
    const kept = [localStorage, this.session];
    [localStorage, this.session] = [new Store(), new Store()];
    await this.byLink();
    [localStorage, this.session] = kept;
  }
  async reload() { await this.close(); return this.open(); }
  /** Longer than the autosave waits. */
  halfAMinute() { return this.do(() => mock.timers.tick(31_000)); }
  text(): string { return this.box.textContent; }
  field(label: RegExp) {
    for (const l of this.box.querySelectorAll('label')) {
      const input = label.test(l.textContent) && (l.querySelector('input,textarea') ?? window.document.getElementById(l.htmlFor));
      if (input) return input;
    }
    return Array.from<any>(this.box.querySelectorAll('input,textarea')).find((i) => label.test(i.placeholder) || label.test(i.getAttribute('aria-label') ?? ''));
  }
  async type(label: RegExp, value: string) {
    const input = this.field(label);
    assert.ok(input, `no field ${label}`);
    const proto = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement : window.HTMLInputElement;
    await this.do(() => {
      Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  }
  async click(name: RegExp) {
    const button = Array.from<any>(this.box.querySelectorAll('button')).filter((b) => name.test(b.textContent)).pop();
    assert.ok(button && !button.disabled, `no button ${name}`);
    await this.do(() => button.click());
  }
  async pick(type: keyof typeof TYPES) {
    const tile = Array.from<any>(this.box.querySelectorAll('div,span')).find((e) => e.children.length === 0 && TYPES[type].test(e.textContent.trim()));
    assert.ok(tile, `no tile ${type}`);
    await this.do(() => tile.click());
  }
  async press(label: string) {
    const button = this.box.querySelector(`button[aria-label="${label}"]`);
    assert.ok(button, `no button ${label}`);
    await this.do(() => button.click());
  }
  async upload(count: number) {
    const input = this.box.querySelector('input[type="file"]');
    const files = Array.from({ length: count }, (_, i) => Object.assign(new Blob(['x']), { name: `${i}.png` }));
    Object.defineProperty(input, 'files', { configurable: true, value: files });
    await this.do(() => input.dispatchEvent(new window.Event('change', { bubbles: true })));
  }
  photos() { return Array.from<any>(this.box.querySelectorAll('img[alt^="Photo "]')).map((img) => img.getAttribute('src')); }
  /** The browser says the page goes away. Every open tab hears it here, so only one may be open. */
  async leave(how: Leaving) {
    assert.equal(open.size, 1);
    await this.do(() => {
      if (how === 'pagehide') return window.dispatchEvent(new window.Event('pagehide'));
      Object.defineProperty(window.document, 'visibilityState', { configurable: true, value: 'hidden' });
      window.document.dispatchEvent(new window.Event('visibilitychange'));
      delete window.document.visibilityState;
    });
  }
  async toPhotos() { while (!/Photos of the sale/.test(this.text())) await this.click(/^Continue/); }
  name() { return this.field(/Sale name/)?.value; }
  /** Fills in the steps from the first one and stops at the last. */
  async fill(name: string, address: string, day: string) {
    if (!this.name()) await this.pick('YARD');
    await this.type(/Sale name/, name);
    await this.click(/^Continue/);
    await this.type(/Start date/, day);
    await this.type(/End date/, day);
    await this.type(/address/i, address);
    await this.type(/^City/, 'Paw Paw');
    await this.type(/^State/, 'MI');
    await this.type(/^ZIP/, '49079');
    await this.toReview();
  }
  async toReview() {
    for (let i = 0; i < 4 && !/Publish now/.test(this.text()); i++) await this.click(/^(Continue|Skip photos)/);
  }
  async publish() {
    await this.click(/^Publish now/);
    await this.click(/^Publish, then/);
  }
}
type Leaving = 'pagehide' | 'hidden';
const open = new Set<Tab>();

afterEach(async () => {
  for (const tab of Array.from(open)) await tab.close();
  localStorage = new Store();
  user = ME;
  sales = [];
  keys.clear();
  scrolledTo = null;
  broughtIntoView = [];
  said = [];
  calls = [];
  pushes = [];
  failure = null;
  afterLook = null;
  signedIn = 'yes';
  firstSaleIsFree = false;
  uploading = null;
  uploaded = 0;
  suggested = [];
});

const live = () => sales.map(({ title, address, status }) => [title, address, status]);
const drafts = () => Array.from(localStorage.items.keys()).filter((key) => key !== 'findasale_create_sale_draft_server_sales');
const FIRST = ['Weekend sale', '12 Oak St', 'PUBLISHED'];
const SECOND = ['Summer sale', '77 Pine Ave', 'PUBLISHED'];

for (const free of [false, true]) {
  test(`a sale that is live isn't the draft of the next one, ${free ? 'behind the PRO pop-up' : 'on the "is live" screen'}`, async () => {
    firstSaleIsFree = free;
    const tab = await new Tab().open();
    await tab.fill('Weekend sale', '12 Oak St', '2099-05-01');
    await tab.publish();
    assert.match(tab.text(), free ? /first sale is on PRO/ : /is live/);
    await tab.halfAMinute();
    assert.deepEqual(drafts(), []);
    assert.equal(tab.session.items.size, 0);

    // Later, in the same tab and in a new one.
    for (const next of [await tab.reload(), await new Tab().open()]) {
      assert.equal(next.name(), '');
      assert.doesNotMatch(next.text(), /Saved as draft/);
      await next.close();
    }
    const next = await new Tab().open();
    await next.fill('Summer sale', '77 Pine Ave', '2099-06-05');
    await next.publish();
    assert.deepEqual(live(), [FIRST, SECOND]);
  });
}

for (const exit of ['Save draft & exit', 'Add items first'] as const) {
  test(`"${exit}" ends the form too, while the page is still there`, async () => {
    const tab = await new Tab().open();
    await tab.fill('Weekend sale', '12 Oak St', '2099-05-01');
    if (exit === 'Add items first') await tab.click(/^Publish now/);
    await tab.click(new RegExp(exit));
    assert.deepEqual(pushes, ['/organizer/add-items/s1']);
    await tab.halfAMinute();
    assert.deepEqual(drafts(), []);
    const next = await tab.reload();
    assert.equal(next.name(), '');
    await next.fill('Summer sale', '77 Pine Ave', '2099-06-05');
    await next.publish();
    assert.deepEqual(live(), [['Weekend sale', '12 Oak St', 'DRAFT'], SECOND]);
  });
}

/** A draft that is on the server, open in two tabs at the last step. */
async function twoTabs() {
  const one = await new Tab().open();
  await one.fill('Weekend sale', '12 Oak St', '2099-05-01');
  failure = { on: /PATCH/, when: 'before', status: 500 };
  await one.publish();
  failure = null;
  assert.equal(sales[0].status, 'DRAFT');
  const two = await new Tab().open();
  assert.equal(two.name(), 'Weekend sale');
  return [one, two];
}

for (const reload of [false, true]) {
  for (const name of ['Summer sale', 'Weekend sale']) {
    test(`two tabs with one draft: the live sale stays as it is, and the second tab makes "${name}"${reload ? ', reloaded' : ''}`, async () => {
      const [one, two] = await twoTabs();
      await one.publish();
      if (reload) {
        await two.reload();
        assert.equal(two.name(), 'Weekend sale'); // what was typed is kept
        assert.doesNotMatch(two.text(), /Saved as draft/);
      }
      calls = [];
      await two.fill(name, '77 Pine Ave', '2099-06-05');
      await two.publish();
      assert.match(two.text(), /is live/);
      assert.deepEqual(live(), [FIRST, [name, '77 Pine Ave', 'PUBLISHED']]);
      assert.deepEqual(calls.filter((c) => !c.startsWith('GET')), ['POST /sales', 'PATCH /sales/s2/status']);
    });
  }
}

test('the same form published in both tabs is one sale, and the second tab leaves nothing behind', async () => {
  const [one, two] = await twoTabs();
  await one.publish();
  await two.halfAMinute(); // forgotten in the background
  assert.deepEqual(drafts(), []);
  await two.toReview();
  calls = [];
  await two.publish();
  assert.match(two.text(), /is live/);
  assert.deepEqual(live(), [FIRST]);
  assert.deepEqual(calls.filter((c) => !c.startsWith('GET')), []);
});

for (const moment of ['before the second tab saves', 'between its look at the sale and the save']) {
  test(`published where this browser knows nothing of it, ${moment}: not saved over`, async () => {
    const [one, two] = await twoTabs();
    await one.close();
    const publish = () => { sales[0].status = 'PUBLISHED'; }; // from add-items, or on the phone
    await two.fill('Summer sale', '77 Pine Ave', '2099-06-05');
    if (moment.startsWith('before')) publish();
    else afterLook = publish;
    await two.publish();
    assert.deepEqual(live(), [FIRST, SECOND]);
  });
}

test('publishing worked but the answer got lost: trying again is the same sale', async () => {
  const tab = await new Tab().open();
  await tab.fill('Weekend sale', '12 Oak St', '2099-05-01');
  failure = { on: /PATCH/, when: 'after' };
  await tab.publish();
  assert.doesNotMatch(tab.text(), /is live/);
  failure = null;
  await tab.publish();
  assert.match(tab.text(), /is live/);
  assert.deepEqual(live(), [FIRST]);
});

for (const change of ['nothing', 'the name', 'a reload'] as const) {
  test(`the sale was made but the answer got lost, then ${change === 'nothing' ? 'nothing changed' : change}: trying again leaves no extra draft`, async () => {
    const tab = await new Tab().open();
    await tab.fill('Weekend sale', '12 Oak St', '2099-05-01');
    failure = { on: /^POST \/sales$/, when: 'after' };
    await tab.publish();
    assert.doesNotMatch(tab.text(), /is live/);
    failure = null;
    assert.deepEqual(live(), [['Weekend sale', '12 Oak St', 'DRAFT']]);
    if (change === 'the name') {
      await tab.click(/^(← )?Back/);
      await tab.reload();
      await tab.fill('Summer sale', '77 Pine Ave', '2099-06-05');
    } else if (change === 'a reload') {
      await tab.reload();
      await tab.toReview();
    }
    await tab.publish();
    assert.match(tab.text(), /is live/);
    assert.deepEqual(live(), [change === 'the name' ? SECOND : FIRST]);
  });
}

test('the next sale of a form that went on to add its items is a new one, not that draft again', async () => {
  const [one, two] = await twoTabs();
  await one.click(/Save draft & exit/);
  await two.fill('Summer sale', '77 Pine Ave', '2099-06-05');
  await two.publish();
  assert.deepEqual(live(), [['Weekend sale', '12 Oak St', 'DRAFT'], SECOND]);
});

test('the "is live" message is in view, and its heading has the focus', async () => {
  const tab = await new Tab().open();
  await tab.fill('Weekend sale', '12 Oak St', '2099-05-01');
  scrolledTo = null; // the last step, scrolled down to its button
  await tab.publish();
  await new Promise((done) => window.setTimeout(done, 10)); // one tick after the dialog has moved the focus
  assert.deepEqual(scrolledTo, [0, 0]);
  assert.equal(window.document.activeElement?.tagName, 'H1');
  assert.match(window.document.activeElement.textContent, /Weekend sale is live/);
});

test('a draft that is still a draft is updated, also after a reload', async () => {
  const [one, two] = await twoTabs();
  await one.close();
  await two.reload();
  assert.match(two.text(), /Saved as draft/);
  await two.fill('Summer sale', '77 Pine Ave', '2099-06-05');
  await two.publish();
  assert.deepEqual(live(), [SECOND]);
});

/** A draft that was saved to the account an hour ago, with the page still open. */
async function savedDraft() {
  const [one, two] = await twoTabs();
  await two.close();
  calls = [];
  return one;
}

test('the sign-in cookie ran out: the draft is still there, and stays the one sale', async () => {
  const tab = await savedDraft();
  signedIn = 'cookie ran out';
  await tab.publish();
  assert.match(tab.text(), /is live/);
  assert.deepEqual(live(), [FIRST]);
  assert.equal(calls.includes('POST /sales'), false);
});

test('the session ended: nothing is known of the draft, so no second sale and the form stays', async () => {
  const tab = await savedDraft();
  signedIn = 'session ended';
  await tab.publish();
  assert.doesNotMatch(tab.text(), /is live/);
  signedIn = 'yes'; // signed in again
  await tab.reload();
  assert.match(tab.text(), /Saved as draft/);
  await tab.toReview();
  await tab.publish();
  assert.deepEqual(live(), [FIRST]);
});

test('a page that opens without the cookie keeps its draft', async () => {
  const tab = await savedDraft();
  signedIn = 'cookie ran out';
  await tab.reload();
  assert.match(tab.text(), /Saved as draft/);
  await tab.toReview();
  await tab.publish();
  assert.deepEqual(live(), [FIRST]);
});

test('a draft that really was deleted becomes a new sale', async () => {
  const tab = await savedDraft();
  sales[0].id = 'deleted';
  signedIn = 'cookie ran out';
  await tab.publish();
  assert.match(tab.text(), /is live/);
  assert.deepEqual(live(), [['Weekend sale', '12 Oak St', 'DRAFT'], FIRST]);
  assert.equal(calls.filter((c) => c === 'POST /sales').length, 1);
});

/** At the photos, with the steps before them filled in. */
async function atPhotos() {
  const tab = await new Tab().open();
  await tab.pick('YARD');
  await tab.type(/Sale name/, 'Weekend sale');
  await tab.click(/^Continue/);
  await tab.type(/Start date/, '2099-05-01');
  await tab.type(/End date/, '2099-05-01');
  await tab.type(/address/i, '12 Oak St');
  await tab.type(/^City/, 'Paw Paw');
  await tab.type(/^State/, 'MI');
  await tab.type(/^ZIP/, '49079');
  await tab.toPhotos();
  return tab;
}

test('every change of the photos is there after a reload right away', async () => {
  const tab = await atPhotos();
  const reloaded = async () => {
    await tab.reload();
    assert.equal(tab.name(), 'Weekend sale');
    await tab.toPhotos();
    return tab.photos();
  };
  await tab.upload(3);
  assert.equal(tab.photos().length, 3);
  assert.deepEqual(await reloaded(), ['photo-1', 'photo-2', 'photo-3']);
  await tab.press('Move photo 2 left'); // another cover
  assert.deepEqual(await reloaded(), ['photo-2', 'photo-1', 'photo-3']);
  await tab.press('Move photo 2 right');
  assert.deepEqual(await reloaded(), ['photo-2', 'photo-3', 'photo-1']);
  await tab.press('Remove photo 1');
  assert.deepEqual(await reloaded(), ['photo-3', 'photo-1']);
  await tab.upload(1); // on top of the ones that came back
  assert.deepEqual(await reloaded(), ['photo-3', 'photo-1', 'photo-4']);
  await tab.toReview();
  await tab.publish();
  assert.deepEqual(sales[0].photoUrls, ['photo-3', 'photo-1', 'photo-4']);
  assert.deepEqual(drafts(), []);
});

test('an upload that ends on a later step is kept, and one that ends when the sale is live brings nothing back', async () => {
  for (const isLive of [false, true]) {
    let end = () => {};
    uploading = new Promise<void>((done) => { end = done; });
    const tab = await atPhotos();
    await tab.upload(1);
    await tab.toReview();
    if (isLive) await tab.publish();
    await tab.do(() => end());
    await tab.reload();
    if (isLive) {
      assert.deepEqual(drafts(), []);
      assert.equal(tab.name(), '');
    } else {
      await tab.toPhotos();
      assert.deepEqual(tab.photos(), ['photo-1']);
    }
    await tab.close();
    localStorage = new Store();
  }
});

test("photos of the account that didn't load are not replaced by the ones added meanwhile", async () => {
  const tab = await savedDraft();
  sales[0].photoUrls = ['a', 'b']; // added elsewhere, so this browser never had them
  failure = { on: /^GET .sales.s1/, when: 'before', status: 500 };
  await tab.reload();
  await tab.leave('pagehide');
  await tab.toPhotos();
  assert.match(tab.text(), /couldn't load the photos/);
  await tab.upload(1);
  failure = null;
  await tab.reload();
  await tab.toPhotos();
  assert.deepEqual(tab.photos(), ['a', 'b', 'photo-1']);
  await tab.toReview();
  await tab.publish();
  assert.deepEqual(sales.map((s) => s.photoUrls), [['a', 'b', 'photo-1']]);
});

for (const how of ['pagehide', 'hidden'] as const) {
  test(`what was typed a moment ago is there after a reload (${how})`, async () => {
    const tab = await new Tab().open();
    await tab.pick('YARD');
    await tab.type(/Sale name/, 'Weekend sale');
    await tab.leave(how);
    await tab.reload();
    assert.equal(tab.name(), 'Weekend sale');
  });

  test(`leaving saves nothing when there is nothing new (${how})`, async () => {
    const empty = await new Tab().open();
    await empty.leave(how);
    assert.deepEqual(drafts(), []);
    await empty.pick('YARD');
    await empty.type(/Sale name/, 'Weekend sale');
    await empty.leave(how);
    // A later draft of another tab is the last one of this browser, and stays it.
    const later = new Map(localStorage.items).set('findasale_create_sale_draft', '{"title":"Later","draftKey":"later"}');
    localStorage.items = new Map(later);
    await empty.leave(how);
    await empty.reload();
    assert.equal(empty.name(), 'Weekend sale');
    await empty.leave(how);
    assert.deepEqual(localStorage.items, later);
  });

  test(`leaving a sale that is live doesn't make it the next draft (${how})`, async () => {
    const tab = await atPhotos();
    await tab.upload(1);
    await tab.toReview();
    await tab.publish();
    await tab.leave(how);
    assert.deepEqual(drafts(), []);
    assert.equal(tab.session.items.size, 0);
    await tab.reload();
    assert.equal(tab.name(), '');
    await tab.fill('Summer sale', '77 Pine Ave', '2099-06-05');
    await tab.publish();
    assert.deepEqual(live(), [FIRST, SECOND]);
    assert.deepEqual(sales.map((s) => s.photoUrls), [['photo-1'], []]);
  });
}

test('"Start fresh" stays fresh when the page is left', async () => {
  const tab = await new Tab().open();
  await tab.pick('YARD');
  await tab.type(/Sale name/, 'Weekend sale');
  await tab.leave('pagehide');
  const form = JSON.parse(localStorage.getItem('findasale_create_sale_draft')!);
  const old = JSON.stringify({ ...form, startDate: '2020-05-01', endDate: '2020-05-01' });
  for (const store of [localStorage, tab.session]) store.setItem('findasale_create_sale_draft', old);
  await tab.reload();
  await tab.click(/^Start fresh/);
  await tab.leave('pagehide');
  assert.deepEqual(drafts(), []);
  await tab.reload();
  assert.equal(tab.name(), '');
});

test('a tab left open with nothing in it stays away from the draft of another tab', async () => {
  const empty = await new Tab().open();
  const tab = await new Tab().open();
  await tab.pick('YARD');
  await tab.type(/Sale name/, 'Weekend sale');
  await tab.halfAMinute(); // of both tabs: the empty one is first in line, then the other one
  await tab.close();
  await empty.halfAMinute();
  await empty.byLink();
  assert.equal(empty.session.items.size, 0);
  assert.equal(JSON.parse(localStorage.getItem('findasale_create_sale_draft')!).title, 'Weekend sale');
  assert.equal((await new Tab().open()).name(), 'Weekend sale');
});

test('the 30 seconds still save what was typed', async () => {
  const tab = await new Tab().open();
  await tab.pick('YARD');
  await tab.type(/Sale name/, 'Weekend sale');
  await tab.halfAMinute();
  await tab.reload();
  assert.equal(tab.name(), 'Weekend sale');
});

test('what was typed a moment ago is there after going to another page by a link', async () => {
  const tab = await new Tab().open();
  await tab.byLink();
  assert.deepEqual(drafts(), []); // nothing typed, nothing kept
  await tab.open();
  await tab.pick('YARD');
  await tab.type(/Sale name/, 'Weekend sale');
  await tab.byLink();
  assert.equal((await tab.open()).name(), 'Weekend sale');
  await tab.type(/Sale name/, 'Summer sale');
  await tab.byLink();
  assert.equal((await new Tab().open()).name(), 'Summer sale'); // in the copy of the browser too
});

test("leaving a sale that is live by a link doesn't make it the next draft", async () => {
  for (const exit of ['publish', 'add items'] as const) {
    const tab = await new Tab().open();
    await tab.fill('Weekend sale', '12 Oak St', '2099-05-01');
    await (exit === 'publish' ? tab.publish() : tab.click(/Save draft & exit/));
    await tab.byLink();
    assert.deepEqual(drafts(), []);
    assert.equal(tab.session.items.size, 0);
  }
});

test('what one account typed is not kept as the draft of the next one', async () => {
  const tab = await new Tab().open();
  await tab.pick('YARD');
  user = { ...ME, id: 'someone else' };
  await tab.type(/Sale name/, 'Weekend sale'); // the page finds out who is signed in now
  await tab.halfAMinute();
  await tab.byLink();
  assert.deepEqual(drafts(), []);
  assert.equal(tab.session.items.size, 0);
});

for (const [then, also] of [['published', null], ['published, and the photos fail once', /^PUT .sales.s1/], ['opened again after a failed try', /^PUT .sales.s1/]] as const) {
  test(`the sale was made but the answer got lost, then a reload and one photo less: it stays away (${then})`, async () => {
    const tab = await atPhotos();
    await tab.upload(3);
    await tab.toReview();
    failure = { on: /^POST \/sales$/, when: 'after' };
    await tab.publish();
    assert.deepEqual(sales[0].photoUrls, ['photo-1', 'photo-2', 'photo-3']);
    failure = null;
    await tab.reload();
    await tab.toPhotos();
    await tab.press('Remove photo 2');
    sales[0].photoUrls = ['photo-1', 'photo-2', 'photo-3', 'from the phone']; // added elsewhere: that one stays
    await tab.toReview();
    if (also) {
      failure = { on: also, when: 'before', status: 500 };
      await tab.publish();
      failure = null;
      if (then.startsWith('opened')) {
        await tab.reload();
        await tab.toPhotos();
        assert.deepEqual(tab.photos(), ['photo-1', 'photo-3', 'from the phone']);
        await tab.toReview();
      }
    }
    await tab.publish();
    assert.match(tab.text(), /is live/);
    assert.deepEqual(sales.map((s) => s.photoUrls), [['photo-1', 'photo-3', 'from the phone']]);
    assert.doesNotMatch(localStorage.getItem('findasale_create_sale_draft_server_sales')!, /photosSent/);
  });
}

test('a refused storefront: the panel with the ways on comes into view with the focus, each time', async () => {
  const tab = await new Tab().open();
  await tab.fill('Weekend sale', '12 Oak St', '2099-05-01');
  failure = { on: /PATCH/, when: 'before', status: 403, data: { code: 'RETAIL_MODE_REQUIRES_TEAMS', upgradeUrl: '/pricing' } };
  for (let time = 0; time < 2; time++) {
    broughtIntoView = [];
    const button = Array.from<any>(tab.box.querySelectorAll('button')).filter((b) => /^Publish now/.test(b.textContent)).pop();
    button.focus(); // as a click does in a browser; the dialog gives the focus back to it
    await tab.publish();
    await tab.do(() => undefined); // it is shown when the dialog is gone
    const panel = window.document.activeElement;
    assert.match(panel.textContent, /^Storefront requires TEAMS.*Upgrade to TEAMSSwitch to Yard Sale/);
    assert.deepEqual(broughtIntoView, [panel]);
    // The toast says what the panel offers, and not where it is.
    assert.match(said[said.length - 1], /TEAMS.*Upgrade.*Yard Sale/);
    assert.doesNotMatch(said[said.length - 1], /below|above/);
  }
  // Only a new refusal does that, not a look at the dialog.
  broughtIntoView = [];
  await tab.click(/^Publish now/);
  await tab.click(/^Go back/);
  await tab.do(() => undefined);
  assert.deepEqual(broughtIntoView, []);
});

test('the photo tips have no figures that nobody measured', async () => {
  const tab = await atPhotos();
  assert.match(tab.text(), /Photo tips/);
  assert.doesNotMatch(tab.text(), /47%|more saves|view-through/);
  assert.match(tab.text(), /wide room shot/);
  assert.match(tab.text(), /3\+ rooms or sale areas/);
});

for (const dark of [false, true]) {
  test(`a picked address reads as it is saved, and its preview can be read in ${dark ? 'dark' : 'light'} mode`, async () => {
    window.document.documentElement.classList.toggle('dark', dark);
    try {
      const tab = await new Tab().open();
      await tab.pick('YARD');
      await tab.type(/Sale name/, 'Weekend sale');
      await tab.click(/^Continue/);
      suggested = [{
        display_name: '219, East Michigan Avenue, Paw Paw Township, Van Buren County, Michigan, 49079, United States',
        lat: '42.2', lon: '-85.9', address: '219 East Michigan Avenue', city: 'Paw Paw', state: 'MI', postcode: '49079',
      }];
      await tab.do(() => window.document.getElementById('address').focus());
      await tab.type(/Sale address/, '219 E Michigan Ave, Paw Paw, MI');
      await tab.do(() => new Promise((done) => setTimeout(done, 1100)));
      const option = tab.box.querySelector('[role="option"]');
      assert.deepEqual(Array.from<any>(option.children).map((line) => line.textContent), ['219 East Michigan Avenue', 'Paw Paw, MI 49079']);
      await tab.do(() => option.click());
      assert.deepEqual([/Sale address/, /^City/, /^State/, /^ZIP/].map((label) => tab.field(label).value), ['219 East Michigan Avenue', 'Paw Paw', 'MI', '49079']);

      const preview = Array.from<any>(tab.box.querySelectorAll('div')).find((e) => e.children.length === 0 && /^📍/.test(e.textContent.trim()));
      const props = preview[Object.keys(preview).find((key) => key.startsWith('__reactProps'))!].style; // jsdom doesn't keep a gradient
      const grounds = props.background.match(/#[0-9a-f]{6}/gi);
      assert.equal(grounds.length, 2);
      const [, r, g_, b, a] = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(props.color) ?? [];
      for (const ground of grounds.map(rgb)) {
        const ratio = contrast(r ? over([r, g_, b].map(Number), Number(a), ground) : rgb(props.color), ground);
        assert.ok(ratio >= 4.5, `${props.color} on ${ground}: ${ratio.toFixed(2)}`);
      }
    } finally {
      window.document.documentElement.classList.remove('dark');
    }
  });
}

test('nothing says how many seconds an item takes: that was never measured', async () => {
  const tab = await atPhotos();
  assert.match(tab.text(), /One photo.*Smart tagging suggests a title and price/);
  assert.doesNotMatch(tab.text(), /\b15 ?s/);
  await tab.close();
  localStorage = new Store();
  const next = await new Tab().open();
  await next.fill('Weekend sale', '12 Oak St', '2099-05-01');
  await next.publish();
  assert.match(next.text(), /Snap one photo and Smart tagging suggests a title and price/);
  assert.doesNotMatch(next.text(), /seconds per item/);
});

// ── the review step and the row of buttons ──

test('the review step gives the preview it talks about: the draft is saved, then shown to its owner', async () => {
  const tab = await new Tab().open();
  await tab.fill('Weekend sale', '12 Oak St', '2099-05-01');
  assert.doesNotMatch(tab.text(), /Preview available after/);
  await tab.click(/Save as draft and preview/);
  assert.deepEqual(live(), [['Weekend sale', '12 Oak St', 'DRAFT']]);
  assert.deepEqual(pushes, ['/organizer/preview-sale/s1']);
});

test('on a phone the buttons at the bottom are one row, 44 px high, with a warning above them', async () => {
  const tab = await new Tab().open();
  const button = (name: RegExp) => Array.from<any>(tab.box.querySelectorAll('.sticky button')).find((b) => name.test(b.textContent));
  const looksRight = (...names: RegExp[]) => {
    const row = button(/Save draft/).parentElement;
    const classes = row.className.split(/\s+/);
    // Two columns can't wrap: the left one shrinks and its text goes on two lines.
    for (const name of ['grid', 'grid-cols-[minmax(0,1fr)_auto]', 'sm:flex']) assert.ok(classes.includes(name), row.className);
    for (const name of names) assert.equal(button(name).style.minHeight, '44px', String(name));
    assert.equal(button(names[1]).parentElement.style.whiteSpace, 'nowrap');
  };
  looksRight(/Save draft & exit/, /^Continue/);
  await tab.pick('YARD');
  await tab.type(/Sale name/, 'Weekend sale');
  await tab.click(/^Continue/);
  await tab.type(/Start date/, '2099-05-01');
  await tab.type(/End date/, '2099-05-01');
  await tab.type(/address/i, '12 Oak St');
  await tab.type(/^City/, 'Paw Paw');
  await tab.type(/^State/, 'MI');
  await tab.type(/^ZIP/, '49079');
  await tab.toPhotos();
  looksRight(/Save draft & exit/, /^Skip photos/, /^Back/);
  const warning = Array.from<any>(tab.box.querySelectorAll('.sticky span')).find((e) => /fewer views/.test(e.textContent));
  for (const name of ['col-span-2', 'row-start-1']) assert.ok(warning.className.split(/\s+/).includes(name), warning.className);
});
