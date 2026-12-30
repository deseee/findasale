/**
 * The support chat told a TEAMS organizer that chat is for PRO and TEAMS, because every 403 got that text. The page says what
 * the server says, and "0 requests left" isn't 20.
 * Run: npm test   (node:test through tsx)
 */
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { readFileSync } from 'node:fs';

const { JSDOM } = require('jsdom');
const g = globalThis as any;
const { window } = new JSDOM('<!doctype html><body></body>', { url: 'https://finda.sale/support' });
Object.assign(g, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
/** jsdom lays nothing out and can't scroll. Each message is 100 high here. */
let reducedMotion = false;
let scrolls: { top: number; behavior: string }[] = [];
window.matchMedia = () => ({ matches: reducedMotion });
window.HTMLElement.prototype.scrollTo = function (to: any) { scrolls.push(to); this.scrollTop = to.top; };
window.HTMLElement.prototype.getBoundingClientRect = function (this: any) {
  const list = this.closest('.chatMessages');
  return { top: !list || this === list ? 0 : Array.from(list.children).indexOf(this) * 100 - list.scrollTop };
};

/** What the server answers to a question. */
let answer: () => object = () => ({});
let asked: unknown[] = [];
const refuse = (status: number, data: object) => { throw Object.assign(new Error(`HTTP ${status}`), { response: { status, data } }); };
const api = {
  get: async () => ({ data: { id: 'me', role: 'ORGANIZER', organizer: { subscriptionTier: 'TEAMS' } } }),
  post: async (url: string, body: unknown, config: unknown) => { asked.push([url, body, config]); return { data: answer() }; },
};
const replaced: [RegExp, object][] = [
  [/\/lib\/api\.ts$/, { default: api }],
  [/\.css$/, { default: new Proxy({}, { get: (_, name) => name }) }],
  [/\/next\/router\.js$/, { useRouter: () => ({ query: {} }) }],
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
const React = g.React = fromHere('react');
const { createRoot } = fromHere('react-dom/client');
const { act } = fromHere('react-dom/test-utils');
const Support = fromHere('../../pages/support.tsx').default;
loader._load = load;

let shut = async () => {};
let box: any;
async function ask(question: string) {
  box = window.document.body.appendChild(window.document.createElement('div'));
  const root = createRoot(box);
  shut = async () => { await act(async () => root.unmount()); box.remove(); };
  await act(async () => root.render(React.createElement(Support)));
  const button = Array.from<any>(box.querySelectorAll('button')).find((b) => /Chat with Support/.test(b.textContent));
  await act(async () => button.click());
  const input = box.querySelector('input[aria-label="Type your question..."]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, question);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => { box.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  return box.querySelector('.chatWidget').textContent as string;
}
afterEach(async () => { await shut(); shut = async () => {}; asked = []; scrolls = []; reducedMotion = false; });
after(() => window.close());

test('a question gets its answer, and the last one of the day says 0 left', async () => {
  answer = () => ({ response: 'Open Edit Sale.', timestamp: '2026-12-30T12:00:00Z', remainingRequests: 0 });
  const text = await ask('How do I publish?');
  assert.deepEqual(asked, [['/support/chat', { message: 'How do I publish?' }, { rateLimitToast: false }]]);
  assert.match(text, /Open Edit Sale\./);
  assert.match(text, /\b0 questions left today/);
});

test('a refusal is told in the words of the server', async () => {
  answer = () => refuse(403, { message: 'CSRF token validation failed. Please refresh the page and try again.' });
  const text = await ask('Hello?');
  assert.match(text, /Please refresh the page and try again/);
  assert.doesNotMatch(text, /tiers only/);
});

test('a limit too, and nothing at all has a text of its own', async () => {
  answer = () => refuse(429, { message: 'Chat limit reached (20 per day). Please try again tomorrow.', remaining: 0 });
  const text = await ask('Hello?');
  assert.match(text, /Chat limit reached \(20 per day\)/);
  assert.match(text, /\b0 questions left today/);
  await shut();
  answer = () => { throw new Error('Network Error'); };
  assert.match(await ask('Hello?'), /Failed to send message\. Please try again\./);
});

test('no number is claimed until the server gave one', async () => {
  answer = () => { throw new Error('Network Error'); };
  const text = await ask('Hello?');
  assert.doesNotMatch(text, /left today/);
  const [, hour, a] = /Up to (\d+) questions an hour and (\d+) a day/.exec(text)!;
  const backend = (file: string) => readFileSync(path.join(__dirname, '../../../backend/src', file), 'utf8');
  assert.match(backend('controllers/supportController.ts'), new RegExp(`DAILY_LIMIT = ${a};`));
  assert.match(backend('middleware/rateLimiter.ts'), new RegExp(`supportChatLimiter = rateLimit\\(\\{\\s+windowMs: 60 \\* 60 \\* 1000, // 1 hour\\s+max: ${hour},`));
});

test('the start of the newest question or answer is scrolled into view, inside the list', async () => {
  answer = () => ({ response: 'A long answer', remainingRequests: 9 });
  await ask('Hello?');
  const list = box.querySelector('.chatMessages');
  assert.equal(list.children.length, 2);
  assert.deepEqual(scrolls.map((s) => s.behavior), ['smooth', 'smooth']);
  assert.equal(scrolls[1].top, 100 - 12); // the second message starts at 100
  await shut();
  scrolls = [];
  reducedMotion = true;
  await ask('Hello?');
  assert.deepEqual(scrolls.map((s) => s.behavior), ['auto', 'auto']);
});

test('a message under the list makes it shorter, so the last question is scrolled into view again', async () => {
  answer = () => refuse(429, { message: 'Chat limit reached (20 per day).', remaining: 0 });
  await ask('Hello?');
  assert.equal(box.querySelector('.chatMessages').children.length, 1);
  assert.equal(scrolls.length, 2, 'for the question, and for the message under it');
});

test('a list with an empty line in it, an indented list and a block of code leave no marks behind', async () => {
  answer = () => ({
    response: '1. Open it\n\n   - with `this`\n   - or that\n\n2. Save\n\nThen:\n  - one\n    - deeper\n  - two\n\nRun:\n```csv\ntitle,price\n- **lamp**,5\n```\nor ```x y```. Done',
    remainingRequests: 9,
  });
  await ask('How?');
  const reply = box.querySelector('.assistant');
  const texts = (selector: string) => Array.from<any>(reply.querySelectorAll(selector)).map((e) => e.textContent);
  assert.deepEqual(texts('ol > li > ul > li'), ['with this', 'or that']);
  assert.deepEqual(Array.from<any>(reply.querySelectorAll('ol')).map((e) => e.start), [1, 2]);
  assert.deepEqual(Array.from<any>(reply.querySelectorAll(':scope > ul > li')).map((e) => e.firstChild.textContent), ['one', 'two']);
  assert.deepEqual(texts(':scope > ul > li > ul > li'), ['deeper']);
  assert.deepEqual(texts('pre code'), ['title,price\n- **lamp**,5']);
  assert.deepEqual(texts('p'), ['Then:', 'Run:', 'or x y. Done']);
  assert.doesNotMatch(reply.textContent, /`/);
});

test('paragraphs have space between them, and a long word widens nothing', () => {
  const css = readFileSync(path.join(__dirname, '../../styles/support.module.css'), 'utf8').replace(/\/\*[^]*?\*\//g, '');
  const rules = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g)).map(([, selector, body]) => [selector.trim(), body] as const);
  const { document } = new JSDOM('<div class="chatMessage"><p>a</p><p>b</p></div>').window;
  const style = document.head.appendChild(document.createElement('style'));
  style.textContent = css.replace(/:global\(([^)]*)\)/g, '$1');
  const second = document.querySelectorAll('p')[1];
  assert.equal(document.defaultView.getComputedStyle(second).marginTop, '0.6rem');
  const of = (name: string) => rules.filter(([selector]) => selector === name).map(([, body]) => body).join();
  assert.match(of('.chatSection'), /min-width: 0;/);
  assert.match(of('.chatInput'), /min-width: 0;/);
  assert.match(of('.chatMessage'), /overflow-wrap: anywhere;/);
});

test('an answer is drawn as text with bold, lists and links, never as HTML', async () => {
  answer = () => ({
    response: 'Open your **Dashboard**:\n1. Click **Edit Sale**\n2. Press Publish\n   * or Close Early\n\nLine one\nLine two\n\n* a\n* b\n\n<img src=x onerror=alert(1)> ' +
      '[Fees](https://finda.sale/pricing) [Mail](mailto:support@finda.sale) [bad](javascript:alert(1)) [worse](data:text/html,x)',
    remainingRequests: 9,
  });
  await ask('How?');
  const reply = box.querySelector('.assistant');
  assert.deepEqual(Array.from<any>(reply.querySelectorAll('strong')).map((e) => e.textContent), ['Dashboard', 'Edit Sale']);
  assert.deepEqual(Array.from<any>(reply.querySelector('ol').children).map((e) => e.firstChild.textContent), ['Click ', 'Press Publish']);
  assert.equal(reply.querySelector('ol ul li').textContent, 'or Close Early');
  assert.deepEqual(Array.from<any>(reply.querySelectorAll(':scope > ul > li')).map((e) => e.textContent), ['a', 'b']);
  assert.ok(Array.from<any>(reply.querySelectorAll('p')).some((p) => p.textContent === 'Line one\nLine two'));
  assert.deepEqual(Array.from<any>(reply.querySelectorAll('a')).map((e) => e.getAttribute('href')), ['https://finda.sale/pricing', 'mailto:support@finda.sale']);
  assert.equal(reply.querySelector('img'), null);
  assert.match(reply.textContent, /<img src=x onerror=alert\(1\)>/);
  assert.doesNotMatch(reply.textContent, /\*\*/);
  assert.equal(box.querySelector('.chatMessages').getAttribute('aria-live'), 'polite');
});

test('the counter, the close mark and the small texts of the chat can be read in both modes', () => {
  const css = readFileSync(path.join(__dirname, '../../styles/support.module.css'), 'utf8');
  assert.doesNotMatch(css, /prefers-color-scheme/, 'the site has its own switch for dark mode');
  const hex = (selector: string, property: string) => {
    const block = css.split('\n}').find((b) => b.trim().split('\n').some((line) => line === `${selector} {`));
    return new RegExp(`${property}: (white|#[0-9a-f]+);`).exec(block ?? '')![1].replace('white', '#ffffff').replace(/^#(.)(.)(.)$/, '#$1$1$2$2$3$3');
  };
  const light = (color: string) => {
    const [r, gr, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * gr + 0.0722 * b;
  };
  for (const mode of ['', ':global(.dark) ']) {
    for (const [text, behind] of [['.requestsLeft', '.chatFooter'], ['.closeChat', '.chatHeader'], ['.chatWelcome', '.chatWidget'], ['.chatSpinner', '.chatWidget']]) {
      const [a, b] = [light(hex(mode + text, 'color')), light(hex(mode + behind, 'background'))].sort((x, y) => y - x);
      assert.ok((a + 0.05) / (b + 0.05) >= 4.5, `${mode}${text}: ${((a + 0.05) / (b + 0.05)).toFixed(2)}`);
    }
  }
});
